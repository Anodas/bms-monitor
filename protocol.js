// BMS protocols over BLE: JK (Jikong, JK02_32S frames) and JBD (Xiaoxiang).
// Works in the browser (window.BMSProto) and in Node (module.exports) for tests.
(function (root) {
  "use strict";

  // ---------- helpers ----------
  const u16 = (f, i) => f[i] | (f[i + 1] << 8);
  const s16 = (f, i) => (u16(f, i) << 16) >> 16;
  const u32 = (f, i) => (f[i] | (f[i + 1] << 8) | (f[i + 2] << 16) | (f[i + 3] << 24)) >>> 0;
  const s32 = (f, i) => f[i] | (f[i + 1] << 8) | (f[i + 2] << 16) | (f[i + 3] << 24);
  const ascii = (f, a, b) => {
    let s = "";
    for (let i = a; i < b && f[i]; i++) s += String.fromCharCode(f[i]);
    return s;
  };

  // ---------- JK ----------
  const uuid16 = n => "0000" + n.toString(16).padStart(4, "0") + "-0000-1000-8000-00805f9b34fb";
  // full string UUIDs: Bluefy (iOS) cannot parse the numeric short form
  const JK = { SERVICE: uuid16(0xffe0), CHAR: uuid16(0xffe1), CMD_INFO: 0x97, CMD_CELLS: 0x96 };

  function jkCmd(cmd) {
    const f = new Uint8Array(20);
    f.set([0xaa, 0x55, 0x90, 0xeb, cmd]);
    let s = 0;
    for (let i = 0; i < 19; i++) s += f[i];
    f[19] = s & 0xff;
    return f;
  }

  // Glues BLE notification chunks into 300-byte frames: 55 AA EB 90 <type> <counter> ... <crc>
  class JKAssembler {
    constructor(onFrame) { this.buf = []; this.onFrame = onFrame; }
    push(bytes) {
      for (const b of bytes) this.buf.push(b);
      for (;;) {
        let i = -1;
        for (let k = 0; k + 3 < this.buf.length; k++) {
          if (this.buf[k] === 0x55 && this.buf[k + 1] === 0xaa && this.buf[k + 2] === 0xeb && this.buf[k + 3] === 0x90) { i = k; break; }
        }
        if (i < 0) { this.buf = this.buf.slice(-3); return; }
        if (i > 0) this.buf.splice(0, i);
        if (this.buf.length < 300) return;
        const fr = Uint8Array.from(this.buf.splice(0, 300));
        let s = 0;
        for (let k = 0; k < 299; k++) s += fr[k];
        if ((s & 0xff) === fr[299]) this.onFrame(fr);
      }
    }
  }

  function parseJKInfo(f) {
    return { model: ascii(f, 6, 22), hw: ascii(f, 22, 30), sw: ascii(f, 30, 38),
             uptime_s: u32(f, 38), devname: ascii(f, 46, 62) };
  }

  function parseJKCells(f) {
    const mask = u32(f, 70), cells = [];
    for (let i = 0; i < 32; i++) if ((mask >>> i) & 1) cells.push(u16(f, 6 + 2 * i) / 1000);
    const temps = [162, 164, 144].map(i => s16(f, i)).filter(t => t > -400 && t < 1500).map(t => t / 10);
    const err = u16(f, 166);
    return {
      voltage_V: u32(f, 150) / 1000, current_A: s32(f, 158) / 1000, soc_pct: f[173],
      remain_Ah: u32(f, 174) / 1000, full_Ah: u32(f, 178) / 1000, cycles: u32(f, 182),
      temps_C: temps, cells_V: cells,
      protection: err ? "error bits 0x" + err.toString(16).padStart(4, "0") : "ok",
      charge_fet: !!f[198], discharge_fet: !!f[199],
      bal_current_A: s16(f, 170) / 1000, bal_on: !!f[172],
    };
  }

  // ---------- JBD ----------
  const JBD = { SERVICE: uuid16(0xff00), NOTIFY: uuid16(0xff01), WRITE: uuid16(0xff02) };
  const PROT = ["cell overvolt", "cell undervolt", "pack overvolt", "pack undervolt", "charge overtemp",
                "charge undertemp", "discharge overtemp", "discharge undertemp", "charge overcurrent",
                "discharge overcurrent", "short circuit", "IC error", "FET lock"];

  function jbdReq(reg) {
    const chk = (0x10000 - reg) & 0xffff;
    return Uint8Array.from([0xdd, 0xa5, reg, 0x00, chk >> 8, chk & 0xff, 0x77]);
  }

  // DD <reg> <status> <len> <data...> <chk 2> 77
  class JBDAssembler {
    constructor(onFrame) { this.buf = []; this.onFrame = onFrame; }
    push(bytes) {
      for (const b of bytes) this.buf.push(b);
      for (;;) {
        while (this.buf.length && this.buf[0] !== 0xdd) this.buf.shift();
        if (this.buf.length < 4) return;
        const n = 4 + this.buf[3] + 3;
        if (this.buf.length < n) return;
        const fr = Uint8Array.from(this.buf.splice(0, n));
        this.onFrame({ reg: fr[1], status: fr[2], data: fr.slice(4, 4 + fr[3]) });
      }
    }
  }

  const be16 = (d, i) => (d[i] << 8) | d[i + 1];
  function parseJBDBasic(d) {
    const nntc = d[22], temps = [];
    for (let i = 0; i < nntc; i++) temps.push(Math.round(be16(d, 23 + 2 * i) - 2731) / 10);
    const prot = be16(d, 16), cur = (be16(d, 2) << 16) >> 16;
    const names = PROT.filter((_, i) => (prot >> i) & 1);
    return {
      voltage_V: be16(d, 0) / 100, current_A: cur / 100, remain_Ah: be16(d, 4) / 100,
      full_Ah: be16(d, 6) / 100, cycles: be16(d, 8), soc_pct: d[19],
      charge_fet: !!(d[20] & 1), discharge_fet: !!(d[20] & 2), temps_C: temps,
      bal_on: (be16(d, 12) | be16(d, 14)) !== 0, bal_current_A: 0,
      protection: names.length ? names.join(", ") : "ok",
    };
  }
  function parseJBDCells(d) {
    const out = [];
    for (let i = 0; i + 1 < d.length; i += 2) out.push(be16(d, i) / 1000);
    return out;
  }

  const api = { JK, JBD, jkCmd, JKAssembler, parseJKInfo, parseJKCells,
                jbdReq, JBDAssembler, parseJBDBasic, parseJBDCells };
  root.BMSProto = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
