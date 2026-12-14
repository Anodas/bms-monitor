# BMS Monitor (web)

Battery monitor for **JK BMS** (Jikong) and **JBD / Xiaoxiang** boards over Bluetooth LE, styled after the JK app.
Runs in the browser via Web Bluetooth: on iPhone open it in **Bluefy** (Safari has no Web Bluetooth),
on Android / Windows / macOS in Chrome or Edge.

- Live SOC gauge, voltage, current, power, MOSFET and balancer state, temperatures
- Cell balance: every cell with deviation from average, MAX / MIN marked
- Auto-reconnect, CSV log (menu → Export CSV)
- `?demo` shows simulated data without hardware

## Сборка
Редактируйте `index.src.html`, `style.css`, `protocol.js`, `app.js`, затем `python build.py` — он собирает всё в один `index.html` (чтобы страница не загружалась наполовину при слабом интернете).
