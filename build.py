"""Inline style.css, protocol.js and app.js into index.html (one request = no half-loaded page)."""
import pathlib, re
d = pathlib.Path(__file__).parent
html = (d / "index.src.html").read_text(encoding="utf-8")
css = (d / "style.css").read_text(encoding="utf-8")
html = re.sub(r'<link rel="stylesheet" href="style\.css[^"]*">', lambda m: "<style>\n" + css + "\n</style>", html)
for name in ("protocol.js", "app.js"):
    js = (d / name).read_text(encoding="utf-8")
    html = re.sub(r'<script src="' + re.escape(name) + r'[^"]*"></script>', lambda m: "<script>\n" + js + "\n</script>", html)
assert "style.css" not in html and 'src="app.js' not in html
(d / "index.html").write_text(html, encoding="utf-8")
print("index.html", len(html), "bytes")
