"""Nightlight demo video renderer: one encoded mp4 per scene, drawn with cairo."""
import json, math, random, subprocess, sys, os
import cairocffi as cairo

W, H, FPS = 1920, 1080, 30
A = "/home/claude/video/assets"
OUT = "/home/claude/video/scenes"
os.makedirs(OUT, exist_ok=True)
T = json.load(open("/home/claude/video/vo/timing3.json"))
CFG = json.load(open("/home/claude/video/config.json"))

# palette
BG1, BG2 = (0.035, 0.05, 0.10), (0.07, 0.09, 0.17)
PANEL = (0.075, 0.095, 0.16)
EDGE = (0.16, 0.2, 0.3)
TXT = (0.91, 0.93, 0.96)
MUTED = (0.55, 0.6, 0.7)
AMBER = (0.98, 0.72, 0.30)
GREEN = (0.36, 0.84, 0.6)
RED = (1.0, 0.42, 0.42)
BLUE = (0.45, 0.62, 1.0)
SANS, MONO, SERIF = "Inter", "DejaVu Sans Mono", "DejaVu Serif"

def clamp(x, a=0.0, b=1.0): return max(a, min(b, x))
def ease(x): x = clamp(x); return 1 - (1 - x) ** 3
def fade(t, start, dur=0.5): return ease((t - start) / dur)

_img = {}
def img(name):
    if name not in _img: _img[name] = cairo.ImageSurface.create_from_png(f"{A}/{name}")
    return _img[name]

def rgba(c, a=1.0): return (*c, a)

def back(x, k=1.70158):
    x = clamp(x); x -= 1; return x * x * ((k + 1) * x + k) + 1
def pop(t, start, dur=0.45): return back((t - start) / dur)
def smooth(x): x = clamp(x); return x * x * (3 - 2 * x)
def lerp(a, b, x): return a + (b - a) * x

def camera(ctx, t, d, zoom=0.05, pan=(0, 0)):
    """slow push-in across the whole scene"""
    k = smooth(t / max(d, 0.01)); z = 1 + zoom * k
    ctx.translate(W / 2 + pan[0] * k, H / 2 + pan[1] * k); ctx.scale(z, z); ctx.translate(-W / 2, -H / 2)

def focus(ctx, cx, cy, z):
    """zoom the frame around a point (cx, cy) by z, keeping that point centred-ish"""
    ctx.translate(W / 2, H / 2); ctx.scale(z, z); ctx.translate(-cx, -cy)

def shake(ctx, t, start, dur=0.5, amp=18):
    k = (t - start) / dur
    if 0 <= k < 1:
        a = amp * (1 - k) ** 2
        ctx.translate(a * math.sin(t * 91), a * math.cos(t * 73))

def rise(ctx, t, start, dur=0.55, dist=40):
    """returns alpha and y-offset for a slide-up entrance"""
    a = fade(t, start, dur * 0.7); return a, (1 - ease((t - start) / dur)) * dist

def rrect(ctx, x, y, w, h, r):
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0); ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi); ctx.arc(x + r, y + r, r, math.pi, 1.5 * math.pi)
    ctx.close_path()

def text(ctx, s, x, y, size, color=TXT, alpha=1.0, font=SANS, bold=False, align="left", italic=False):
    ctx.select_font_face(font, cairo.FONT_SLANT_ITALIC if italic else cairo.FONT_SLANT_NORMAL,
                         cairo.FONT_WEIGHT_BOLD if bold else cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(size)
    ext = ctx.text_extents(s)
    if align == "center": x -= ext[4] / 2
    elif align == "right": x -= ext[4]
    ctx.set_source_rgba(*color, alpha); ctx.move_to(x, y); ctx.show_text(s)
    return ext[4]

def wrap(ctx, s, size, maxw, font=SANS, bold=False):
    ctx.select_font_face(font, cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD if bold else cairo.FONT_WEIGHT_NORMAL)
    ctx.set_font_size(size); words = s.split(); lines = []; cur = ""
    for w_ in words:
        t = (cur + " " + w_).strip()
        if ctx.text_extents(t)[4] > maxw and cur: lines.append(cur); cur = w_
        else: cur = t
    if cur: lines.append(cur)
    return lines

random.seed(7)
STARS = [(random.random() * W, random.random() * H * 0.75, random.random() * 1.6 + 0.4, random.random() * 6.28) for _ in range(170)]

def background(ctx, t, glow=0.5):
    g = cairo.LinearGradient(0, 0, 0, H); g.add_color_stop_rgb(0, *BG1); g.add_color_stop_rgb(1, *BG2)
    ctx.set_source(g); ctx.paint()
    for x, y, r, ph in STARS:
        a = 0.25 + 0.35 * (0.5 + 0.5 * math.sin(t * 1.3 + ph))
        ctx.set_source_rgba(1, 1, 1, a * 0.6); ctx.arc(x, y, r, 0, 6.283); ctx.fill()
    rg = cairo.RadialGradient(W * 0.82, H * 0.12, 0, W * 0.82, H * 0.12, 520)
    rg.add_color_stop_rgba(0, *AMBER, 0.16 * glow); rg.add_color_stop_rgba(1, *AMBER, 0)
    ctx.set_source(rg); ctx.paint()

def panel(ctx, x, y, w, h, r=18, fill=PANEL, alpha=0.96, edge=True):
    ctx.save(); rrect(ctx, x + 6, y + 14, w, h, r); ctx.set_source_rgba(0, 0, 0, 0.35 * alpha); ctx.fill(); ctx.restore()
    rrect(ctx, x, y, w, h, r); ctx.set_source_rgba(*fill, alpha); ctx.fill()
    if edge: rrect(ctx, x, y, w, h, r); ctx.set_source_rgba(*EDGE, alpha); ctx.set_line_width(1.5); ctx.stroke()

def window(ctx, x, y, w, h, title, alpha=1.0):
    panel(ctx, x, y, w, h, 16, alpha=alpha)
    for i, c in enumerate([(1, .37, .34), (1, .74, .2), (.2, .8, .35)]):
        ctx.set_source_rgba(*c, 0.9 * alpha); ctx.arc(x + 26 + i * 22, y + 24, 6.5, 0, 6.283); ctx.fill()
    text(ctx, title, x + w / 2, y + 30, 18, MUTED, alpha, MONO, align="center")
    ctx.set_source_rgba(*EDGE, alpha); ctx.rectangle(x, y + 48, w, 1.5); ctx.fill()

def draw_image(ctx, name, x, y, w, alpha=1.0, crop_h=None):
    s = img(name); sc = w / s.get_width(); h = (crop_h or s.get_height()) * sc
    ctx.save(); ctx.rectangle(x, y, w, h); ctx.clip()
    ctx.translate(x, y); ctx.scale(sc, sc); ctx.set_source_surface(s, 0, 0); ctx.paint_with_alpha(alpha); ctx.restore()
    return sc, h

def caption(ctx, sid, t):
    for ln in T[sid]["lines"]:
        if ln["start"] - 0.05 <= t < ln["end"] + 0.25:
            a = min(fade(t, ln["start"] - 0.05, 0.18), 1 - clamp((t - ln["end"] - 0.05) / 0.2))
            lines = wrap(ctx, ln["text"], 36, 1500)
            bh = 30 + 50 * len(lines); by = H - 70 - bh
            rrect(ctx, W / 2 - 800, by, 1600, bh, 14); ctx.set_source_rgba(0.02, 0.03, 0.07, 0.72 * a); ctx.fill()
            for i, l in enumerate(lines):
                text(ctx, l, W / 2, by + 52 + i * 50, 36, TXT, a, SANS, align="center")

def badge(ctx, cx, cy, label, color, scale=1.0, alpha=1.0, sub=None):
    r = 92 * scale
    ctx.set_source_rgba(*color, 0.18 * alpha); ctx.arc(cx, cy, r + 18, 0, 6.283); ctx.fill()
    ctx.set_source_rgba(*color, alpha); ctx.arc(cx, cy, r, 0, 6.283); ctx.set_line_width(7); ctx.stroke()
    text(ctx, label, cx, cy + 40 * scale, 118 * scale, color, alpha, SANS, True, "center")
    if sub: text(ctx, sub, cx, cy + r + 52, 26, MUTED, alpha, SANS, align="center")

def clock(ctx, x, y, hhmm, alpha=1.0, size=64):
    text(ctx, hhmm, x, y, size, AMBER, alpha, MONO, True, "center")

def mins_to_hhmm(m): m = int(m) % 1440; return f"{m // 60:02d}:{m % 60:02d}"

def logline(ctx, x, y, agent, msg, alpha=1.0, hl=None, size=21):
    col = {"scout": BLUE, "triage": (0.75, 0.6, 1), "fixer": AMBER, "gatekeeper": GREEN, "report": (1, .55, .75),
           "system": MUTED, "tirion": AMBER, "tool": BLUE}.get(agent, MUTED)
    w = text(ctx, f"{agent:<11}", x, y, size, col, alpha, MONO, True)
    text(ctx, msg, x + w + 6, y, size, hl or TXT, alpha, MONO)

def scroll_lines(ctx, items, progress, x, y, lh, maxlines, draw, alpha=1.0, clip_h=None):
    """items revealed smoothly: progress is a float count of revealed lines"""
    n = int(progress); frac = progress - n
    first = max(0, n - maxlines)
    off = frac * lh if n >= maxlines else 0
    ctx.save()
    if clip_h: ctx.rectangle(x - 10, y - lh, 2000, clip_h); ctx.clip()
    for i, it in enumerate(items[first:min(len(items), n + 1)]):
        idx = first + i
        a = alpha if idx < n else alpha * frac
        dy = 0 if idx < n else (1 - frac) * 14
        draw(it, x, y + i * lh - off + dy, a)
    ctx.restore()

def load_log(path):
    out = []
    for l in open(path):
        d = json.loads(l)
        if "heartbeat" in d.get("description", ""): continue
        out.append(d)
    return out

def short(s, n=100):
    s = s.replace("https://redoxwork.github.io/nightlight/demo-site/", "/").replace("http://127.0.0.1:8766/", "/")
    return s if len(s) <= n else s[:n - 1] + "…"

# ---------------- scenes (v2, with motion) ----------------
AGENTS = [("Scout", "finds issues", BLUE), ("Triage", "decides what's safe", (0.75, 0.6, 1)),
          ("Fixer", "hands work to Tirion", AMBER), ("Gatekeeper", "checks every change", GREEN),
          ("Reporter", "writes the report", (1, .55, .75))]

def moon(ctx, t, x=1560, y=200, a=1.0):
    rg = cairo.RadialGradient(x, y, 0, x, y, 260)
    rg.add_color_stop_rgba(0, *AMBER, 0.35 * a); rg.add_color_stop_rgba(1, *AMBER, 0)
    ctx.set_source(rg); ctx.arc(x, y, 260, 0, 6.283); ctx.fill()
    ctx.push_group()
    ctx.set_source_rgba(1, 0.86, 0.6, 0.95); ctx.arc(x, y, 62, 0, 6.283); ctx.fill()
    ctx.set_operator(cairo.OPERATOR_DEST_OUT); ctx.set_source_rgba(0, 0, 0, 1); ctx.arc(x + 30, y - 18, 58, 0, 6.283); ctx.fill()
    ctx.set_operator(cairo.OPERATOR_OVER)
    ctx.pop_group_to_source(); ctx.paint_with_alpha(a)

def words_in(ctx, words, x, y, size, t, start, gap=0.12, color=TXT, bold=True, center=True):
    ctx.select_font_face(SANS, 0, cairo.FONT_WEIGHT_BOLD if bold else 0); ctx.set_font_size(size)
    total = sum(ctx.text_extents(w_ + " ")[4] for w_ in words)
    cx = x - total / 2 if center else x
    for i, w_ in enumerate(words):
        st = start + i * gap; a = fade(t, st, 0.25); sc = 0.6 + 0.4 * pop(t, st, 0.45)
        adv = ctx.text_extents(w_ + " ")[4]
        if a > 0:
            ctx.save(); ctx.translate(cx + adv / 2, y - size * 0.35); ctx.scale(sc, sc)
            dy = (1 - ease((t - st) / 0.5)) * 30
            text(ctx, w_, 0, size * 0.35 + dy, size, color, a, SANS, bold, "center"); ctx.restore()
        cx += adv

def s1(ctx, t, d):
    background(ctx, t, glow=0.3 + 0.7 * fade(t, 0, 2))
    ctx.save(); ctx.translate(-t * 6, t * 2); moon(ctx, t, 1600, 210, fade(t, 0, 1.5)); ctx.restore()
    L = T["s1"]["lines"]
    ctx.save(); camera(ctx, t, d, 0.07)
    m = 16 * 60 + 52 + int((t ** 1.6) * 1.2)
    a, dy = rise(ctx, t, 0.0)
    clock(ctx, W / 2, 190 + dy, mins_to_hhmm(m), a)
    words_in(ctx, ["What", "if", "you", "could", "ship…"], W / 2, 420, 96, t, 0.15, 0.16)
    words_in(ctx, ["while", "you", "sleep?"], W / 2, 535, 96, t, 1.1, 0.2, AMBER)
    a = fade(t, L[1]["start"], 0.5) * (1 - fade(t, L[2]["start"] - 0.2, 0.4))
    text(ctx, "N I G H T L I G H T", W / 2, 650, 34, MUTED, a, SANS, True, "center")
    t0 = L[2]["start"]
    for i, (name, _, col) in enumerate(AGENTS):
        st = t0 + i * 0.3; a = fade(t, st, 0.3); sc = pop(t, st, 0.5)
        cx = W / 2 + (i - 2) * 230; cy = 700
        if a <= 0: continue
        ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc)
        pulse = 1 + 0.12 * math.sin(t * 3 + i)
        ctx.set_source_rgba(*col, 0.18 * a); ctx.arc(0, 0, 50 * pulse, 0, 6.283); ctx.fill()
        ctx.set_source_rgba(*col, a); ctx.arc(0, 0, 17, 0, 6.283); ctx.fill()
        text(ctx, name, 0, 80, 28, TXT, a, SANS, True, "center"); ctx.restore()
        if i < 4 and t > st + 0.3:
            ctx.set_source_rgba(*col, 0.35 * a); ctx.set_line_width(2)
            ctx.move_to(cx + 30, cy); ctx.line_to(cx + 200, cy); ctx.stroke()
            px = cx + 30 + ((t * 120 + i * 40) % 170)
            ctx.set_source_rgba(*col, a); ctx.arc(px, cy, 4, 0, 6.283); ctx.fill()
    ctx.restore()
    caption(ctx, "s1", t)

BOX_LABELS = {"image-alt": "missing alt text", "color-contrast": "hard to read", "broken-link": "dead link",
              "label": "no label", "html-has-lang": "no language", "document-title": "no title"}
BOXES = json.load(open(f"{A}/boxes.json"))

def issue_boxes(key, x, y, w):
    sc = w / 1920; out = []
    for b in BOXES.get(key, []):
        if not b["box"] or b["rule"] in ("html-has-lang", "document-title"): continue
        bx = b["box"]; k = 1.5 * sc
        out.append((b["rule"], x + bx["x"] * k - 6, y + bx["y"] * k - 6, bx["width"] * k + 12, bx["height"] * k + 12))
    return out

def draw_box(ctx, rule, X, Y, BW, BH, a, label=True, t=0):
    if a <= 0: return
    pulse = 0.5 + 0.5 * math.sin(t * 5)
    rrect(ctx, X, Y, BW, BH, 8); ctx.set_source_rgba(*RED, (0.10 + 0.08 * pulse) * a); ctx.fill()
    rrect(ctx, X, Y, BW, BH, 8); ctx.set_source_rgba(*RED, a); ctx.set_line_width(4); ctx.stroke()
    if label:
        lab = BOX_LABELS.get(rule, rule)
        ctx.select_font_face(SANS, 0, 1); ctx.set_font_size(22); tw = ctx.text_extents(lab)[4]
        rrect(ctx, X, Y - 38, tw + 24, 32, 8); ctx.set_source_rgba(*RED, a); ctx.fill()
        text(ctx, lab, X + 12, Y - 15, 22, (1, 1, 1), a, SANS, True)

def s2(ctx, t, d):
    background(ctx, t)
    L = T["s2"]["lines"]
    sx, sy, sw = 330, 140, 1260
    boxes = issue_boxes("before-index.html", sx, sy, sw)
    # order boxes to follow the narration: alt text, label(inset), dead link, hard to read
    order = {"image-alt": 0, "broken-link": 2, "color-contrast": 3}
    boxes.sort(key=lambda b: (order.get(b[0], 9), b[2]))
    t_list = L[2]["start"] + 0.8
    beats = [t_list + 0.0, t_list + 0.5, t_list + 5.6, t_list + 7.6]   # alt, alt, dead link, contrast
    # camera: fly-in, then zoom to each issue as named, then pull back
    ctx.save()
    fly = ease(t / 1.1); ctx.translate(0, (1 - fly) * 160); 
    targets = [(W / 2, H / 2, 1.0)]
    cam = (W / 2, H / 2, 1.0)
    for i, (rule, X, Y, BW, BH) in enumerate(boxes[:4]):
        st = beats[i] if i < len(beats) else beats[-1]
        if t >= st - 0.3: cam = (X + BW / 2, Y + BH / 2, 1.55)
    if t >= L[3]["start"] - 0.2: cam = (W / 2, H / 2, 1.0)
    # smooth camera by blending from a lagged target
    def cam_at(tt):
        c = (W / 2, H / 2, 1.0)
        for i, (rule, X, Y, BW, BH) in enumerate(boxes[:4]):
            st = beats[i] if i < len(beats) else beats[-1]
            if tt >= st - 0.3: c = (X + BW / 2, Y + BH / 2, 1.55)
        if tt >= L[3]["start"] - 0.2: c = (W / 2, H / 2, 1.0)
        return c
    acc = [0, 0, 0]; N = 8
    for j in range(N):
        c = cam_at(t - j * 0.06)
        for q in range(3): acc[q] += c[q] / N
    cx, cy, z = acc
    cx = lerp(W / 2, cx, (z - 1) / 0.55 if z > 1 else 0) if z > 1 else W / 2
    focus(ctx, cx, cy if z > 1 else H / 2, z)
    a = fade(t, 0, 0.5)
    window(ctx, sx, sy - 50, sw, 50 + 1080 * sw / 1920, "crumbandco.example", a)
    draw_image(ctx, "before-index.png", sx, sy, sw, a, 1080)
    for i, (rule, X, Y, BW, BH) in enumerate(boxes[:4]):
        st = beats[i] if i < len(beats) else beats[-1]
        draw_box(ctx, rule, X, Y, BW, BH, fade(t, st, 0.3), True, t)
    ctx.restore()
    # contact page inset slides in for "no label"
    ia_t = t_list + 2.4
    if t > ia_t - 0.1:
        ia = fade(t, ia_t, 0.4) * (1 - fade(t, t_list + 5.2, 0.4))
        if ia > 0:
            off = (1 - ease((t - ia_t) / 0.6)) * 600
            ix, iy, iw = 1250 + off, 330, 600
            window(ctx, ix, iy - 50, iw, 50 + 760 * iw / 1920, "crumbandco.example/contact", ia)
            draw_image(ctx, "before-contact.png", ix, iy, iw, ia, 760)
            for rule, X, Y, BW, BH in issue_boxes("before-contact.html", ix, iy, iw):
                draw_box(ctx, rule, X, Y, BW, BH, fade(t, ia_t + 0.4, 0.3) * ia, True, t)
    ga = fade(t, L[4]["start"], 0.25)
    if ga > 0:
        ctx.save(); shake(ctx, t, L[4]["start"] + 0.15, 0.5, 22)
        s = 1 + 1.2 * (1 - ease((t - L[4]["start"]) / 0.3))
        ctx.set_source_rgba(0.02, 0.03, 0.07, 0.8 * ga); ctx.paint()
        ctx.set_source_rgba(0.04, 0.05, 0.1, ga); ctx.arc(W / 2, 430, 110 * s, 0, 6.283); ctx.fill()
        badge(ctx, W / 2, 430, "D", RED, s, ga, sub="site grade: 68 / 100"); ctx.restore()
    caption(ctx, "s2", t)

TL = json.load(open(f"{A}/tirion-lines.json"))
def tl_draw(it, x, y, a):
    s = it["t"]; ag = "tirion" if s.startswith("tirion:") else "tool"
    msg = s.split(": ", 1)[1] if ": " in s else s
    logline(ctx_holder[0], x, y, ag, short(msg, 70), a, GREEN if "completed" in s else None, 19)
ctx_holder = [None]

def counter(v, t, start, dur=1.6, frm=0): return int(lerp(frm, v, ease((t - start) / dur)))

def s3(ctx, t, d):
    background(ctx, t); ctx_holder[0] = ctx
    L = T["s3"]["lines"]
    ctx.save(); camera(ctx, t, d, 0.04, (-30, 0))
    a, dy = rise(ctx, t, 0.0, 0.7, 80)
    wx, wy, ww, wh = 90, 110 + dy, 1120, 720
    window(ctx, wx, wy, ww, wh, "GitHub Actions: Tirion Build (headless)", a)
    prog = clamp((t - 0.5) / (d - 1.5)) * len(TL)
    scroll_lines(ctx, TL, prog, wx + 28, wy + 92, 26.5, 23, tl_draw, a, clip_h=wh - 70)
    cx = 1300
    b, bdy = rise(ctx, t, 0.4, 0.6, 60)
    panel(ctx, cx, 110 + bdy, 530, 340, alpha=b)
    text(ctx, "TIRION BUILDS", cx + 40, 170 + bdy, 22, MUTED, b, SANS, True)
    nb = max(1, min(10, int(lerp(1, 10, clamp((t - 0.5) / (L[2]["start"] + 1.0))))))
    text(ctx, f"{nb}", cx + 40, 290 + bdy, 110, AMBER, b, SANS, True)
    text(ctx, "/ 10 prompts", cx + 200, 290 + bdy, 30, MUTED, b, SANS)
    text(ctx, "TESTS PASSING", cx + 40, 360 + bdy, 22, MUTED, b, SANS, True)
    text(ctx, f"{counter(125, t, L[2]['start'], 2.0)}", cx + 40, 420 + bdy, 56, GREEN, b, SANS, True)
    gs = L[3]["start"]; ga = fade(t, gs, 0.3)
    if ga > 0:
        ox = (1 - back((t - gs) / 0.6)) * 700
        panel(ctx, cx + ox, 490, 530, 340, alpha=ga)
        text(ctx, "SonarQube Cloud", cx + 40 + ox, 548, 26, TXT, ga, SANS, True)
        text(ctx, "Quality Gate", cx + 40 + ox, 584, 22, MUTED, ga, SANS)
        ps = pop(t, gs + 0.7, 0.5)
        ctx.save(); ctx.translate(cx + 140 + ox, 647); ctx.scale(ps, ps)
        rrect(ctx, -100, -32, 200, 64, 12); ctx.set_source_rgba(*GREEN, ga); ctx.fill()
        text(ctx, "Passed", 0, 12, 32, (0.02, 0.1, 0.05), ga, SANS, True, "center"); ctx.restore()
        for i, (k, v) in enumerate([("Bugs", "0"), ("Vulnerabilities", "0"), ("Code smells", "0"), ("Coverage", "89.6%")]):
            ia = fade(t, gs + 1.0 + i * 0.15, 0.3) * ga
            text(ctx, k, cx + 40 + (i % 2) * 240 + ox, 730 + (i // 2) * 56, 22, MUTED, ia, SANS)
            text(ctx, v, cx + 230 + (i % 2) * 240 + ox, 730 + (i // 2) * 56, 22, GREEN, ia, SANS, True, "right")
    ctx.restore()
    caption(ctx, "s3", t)

def s4(ctx, t, d):
    background(ctx, t)
    L = T["s4"]["lines"]
    starts = [L[1]["start"], L[2]["start"], L[3]["start"], L[4]["start"], L[5]["start"]]
    ctx.save(); camera(ctx, t, d, 0.06)
    words_in(ctx, ["The", "night", "shift"], W / 2, 150, 60, t, 0.1, 0.15)
    y = 420; xs = [W / 2 + (i - 2) * 350 for i in range(5)]
    for i in range(4):
        a = fade(t, starts[i + 1] - 0.4, 0.5)
        x0, x1 = xs[i] + 140, xs[i + 1] - 150
        prog = ease((t - starts[i + 1] + 0.4) / 0.6)
        ctx.set_source_rgba(*MUTED, 0.55 * a); ctx.set_line_width(3)
        ctx.move_to(x0, y); ctx.line_to(lerp(x0, x1, prog), y); ctx.stroke()
        if prog >= 1:
            ctx.move_to(x1 - 12, y - 9); ctx.line_to(x1, y); ctx.line_to(x1 - 12, y + 9); ctx.stroke()
            for q in range(2):
                px = x0 + ((t * 90 + q * 30 + i * 17) % (x1 - x0))
                ctx.set_source_rgba(*AGENTS[i][2], 0.9 * a); ctx.arc(px, y, 5, 0, 6.283); ctx.fill()
    for i, (name, role, col) in enumerate(AGENTS):
        st = starts[i] - 0.15
        a = max(0.22 * fade(t, 0.3, 0.6), fade(t, st, 0.35))
        sc = 0.85 + 0.15 * pop(t, st, 0.5) if t > st else 0.85
        active = starts[i] <= t < (starts[i + 1] if i < 4 else L[6]["start"])
        ctx.save(); ctx.translate(xs[i], y); ctx.scale(sc, sc)
        if active:
            gl = 0.5 + 0.5 * math.sin(t * 4)
            ctx.set_source_rgba(*col, 0.10 + 0.08 * gl); rrect(ctx, -150, -135, 300, 270, 26); ctx.fill()
        panel(ctx, -135, -120, 270, 240, 20, alpha=a)
        if active:
            rrect(ctx, -135, -120, 270, 240, 20); ctx.set_source_rgba(*col, 0.95); ctx.set_line_width(4); ctx.stroke()
        ctx.set_source_rgba(*col, a); ctx.arc(0, -50, 22 + (4 * math.sin(t * 5) if active else 0), 0, 6.283); ctx.fill()
        text(ctx, name, 0, 25, 32, TXT, a, SANS, True, "center")
        text(ctx, role, 0, 66, 21, MUTED, a, SANS, False, "center"); ctx.restore()
    os_ = L[5]["start"] + 1.4; oa = fade(t, os_, 0.5)
    if oa > 0:
        bx0, bx1 = xs[0] - 135, xs[4] + 135; bw = bx1 - bx0
        _, ody = rise(ctx, t, os_, 0.6, 50)
        panel(ctx, bx0, 640 + ody, bw, 110, 18, alpha=oa)
        text(ctx, "Omega  |  durable workflow: every step checkpointed, resumable after a crash", W / 2, 690 + ody, 26, AMBER, oa, SANS, True, "center")
        prog = clamp((t - os_) / 4.0)
        ctx.set_source_rgba(*AMBER, 0.25 * oa); rrect(ctx, bx0 + 40, 718 + ody, bw - 80, 8, 4); ctx.fill()
        ctx.set_source_rgba(*AMBER, oa); rrect(ctx, bx0 + 40, 718 + ody, (bw - 80) * prog, 8, 4); ctx.fill()
        for k in range(6):
            kx = bx0 + 40 + (bw - 80) * k / 5
            if prog * 5 >= k:
                ctx.set_source_rgba(*AMBER, oa); ctx.arc(kx, 722 + ody, 9, 0, 6.283); ctx.fill()
    ctx.restore()
    caption(ctx, "s4", t)

NIGHT = load_log(f"{A}/test-night-run.log")
STRESS = load_log(f"{A}/stress-run.log")
def mk_logdraw(ctx, hl_fn, n=104):
    def f(e, x, y, a): logline(ctx, x, y, e["agent"], short(e["description"], n), a, hl_fn(e["description"]))
    return f

def s5(ctx, t, d):
    background(ctx, t)
    L = T["s5"]["lines"]
    a = fade(t, 0, 0.5)
    clock(ctx, 1760, 92, mins_to_hhmm(17 * 60 + int(t ** 1.35 * 9)), a, 44)
    wx, wy, ww, wh = 90, 120, 1740, 700
    trusted = t < L[3]["start"]
    if trusted:
        ctx.save()
        kt = L[2]["start"] + 0.8
        z = 1 + 0.18 * ease((t - kt) / 1.0); focus(ctx, lerp(W / 2, 640, ease((t - kt) / 1.0)), lerp(H / 2, 560, ease((t - kt) / 1.0)), z)
        window(ctx, wx, wy, ww, wh, "runs/night-…/run.log   (GitHub Actions test run)", a)
        src = [e for e in NIGHT if e["agent"] in ("scout", "triage", "fixer", "gatekeeper")][:15]
        prog = clamp((t - 0.4) / (kt - 0.4)) * len(src)
        scroll_lines(ctx, src, prog, wx + 28, wy + 95, 34, 17, mk_logdraw(ctx, lambda s: GREEN if "kept fix 3 of 8" in s else None), a, clip_h=wh - 70)
        ctx.restore()
        if t > kt + 0.4:
            ka = fade(t, kt + 0.4, 0.3); ps = pop(t, kt + 0.4, 0.5)
            ctx.save(); ctx.translate(1450, 640); ctx.scale(ps, ps)
            panel(ctx, -280, -110, 560, 220, alpha=ka)
            text(ctx, "fix 3 of 8: kept", -240, -45, 34, GREEN, ka, SANS, True)
            text(ctx, f"75  →  {counter(90, t, kt + 0.8, 1.2, 75)}", -240, 50, 72, TXT, ka, SANS, True)
            ctx.restore()
    else:
        st = L[3]["start"]
        ox = (1 - ease((t - st) / 0.6)) * W
        ctx.save(); ctx.translate(ox, 0)
        window(ctx, wx, wy, ww, wh, "runs/r10/run.log   (stress test: a Tirion stand-in that can't fix everything)", a)
        src = [e for e in STRESS if e["agent"] in ("fixer", "gatekeeper")]
        rej = [e for e in src if "rejected" in e["description"] or "applied" in e["description"] or "gave up" in e["description"]][:20]
        prog = clamp((t - st - 0.4) / (L[6]["start"] - st)) * len(rej)
        scroll_lines(ctx, rej, prog, wx + 28, wy + 95, 34, 17,
                     mk_logdraw(ctx, lambda s: AMBER if "gave up" in s else (RED if "rejected" in s else None)), a, clip_h=wh - 70)
        ctx.restore()
        ht = L[5]["start"] + 1.2
        if t > ht:
            ha = fade(t, ht, 0.3); ps = pop(t, ht, 0.5)
            ctx.save(); ctx.translate(1410, 690); ctx.scale(ps, ps)
            panel(ctx, -330, -90, 660, 180, alpha=ha)
            text(ctx, "2 tries, then:", -290, -30, 28, MUTED, ha, SANS)
            text(ctx, "→ needs a human", -290, 45, 52, AMBER, ha, SANS, True)
            ctx.restore()
    caption(ctx, "s5", t)

PLUG = load_log(f"{A}/plug-run.log")
def s6(ctx, t, d):
    background(ctx, t)
    L = T["s6"]["lines"]
    kill_t = L[1]["start"] + 1.4; restart_t = L[2]["start"] + 0.6; hand_t = L[4]["start"]
    wx, wy, ww, wh = 90, 110, 1740, 720
    if t < hand_t:
        a = fade(t, 0, 0.5)
        ctx.save()
        if t >= restart_t: shake(ctx, t, restart_t, 0.25, 6)
        if t < kill_t: camera(ctx, t, kill_t, 0.05)
        window(ctx, wx, wy, ww, wh, "GitHub Actions: Pull the Plug   (real Tirion, real kill -9)", a)
        before = [e for e in PLUG if e["step"] <= 18]; after = [e for e in PLUG if e["step"] > 18][:7]
        def dr(e, x, y, al):
            s = e["description"]; hl = AMBER if ("resumed" in s or "stale lock" in s) else None
            logline(ctx, x, y, e["agent"], f"#{e['step']:<3} " + short(s, 98), al, hl)
        if t < kill_t:
            scroll_lines(ctx, before, clamp(t / kill_t) * len(before), wx + 28, wy + 95, 32, 18, dr, a, clip_h=wh - 70)
        else:
            items = before + (after if t >= restart_t else [])
            prog = len(before) + (clamp((t - restart_t) / 3.0) * len(after) if t >= restart_t else 0)
            scroll_lines(ctx, items, prog, wx + 28, wy + 95, 32, 18, dr, a, clip_h=wh - 70)
        ctx.restore()
        if kill_t <= t < restart_t:
            k = t - kill_t
            ctx.save(); shake(ctx, t, kill_t, 0.6, 30)
            # glitch slices
            if k < 0.35:
                rng = random.Random(int(t * 60))
                for _ in range(9):
                    yy = rng.random() * H; hh = rng.random() * 40 + 6
                    ctx.set_source_rgba(*rng.choice([RED, BLUE, (1, 1, 1)]), 0.35); ctx.rectangle(rng.random() * 200 - 100, yy, W, hh); ctx.fill()
            dark = 0.97 if k > 0.12 else 0.5
            ctx.set_source_rgba(0.01, 0.01, 0.03, dark); ctx.paint()
            ps = pop(t, kill_t + 0.1, 0.4)
            ctx.translate(W / 2, 470); ctx.scale(ps, ps)
            text(ctx, "kill -9", 0, 0, 130, RED, 1, MONO, True, "center")
            text(ctx, "process killed during fix 4 of 8", 0, 90, 34, TXT, fade(t, kill_t + 0.4, 0.4), SANS, False, "center")
            ctx.restore()
        rt = restart_t + 3.4
        if t >= rt:
            ra = fade(t, rt, 0.3); ps = pop(t, rt, 0.5)
            ctx.save(); ctx.translate(1460, 705); ctx.scale(ps, ps)
            panel(ctx, -300, -85, 600, 170, alpha=ra)
            text(ctx, "resumed from step 19", -260, -15, 40, AMBER, ra, SANS, True)
            text(ctx, "nothing redone, nothing lost", -260, 37, 26, MUTED, ra, SANS)
            ctx.restore()
    else:
        tt = t - hand_t
        a = fade(tt, 0, 0.5)
        ctx.save(); camera(ctx, tt, d - hand_t, 0.05)
        words_in(ctx, ["The", "real", "night:", "GitHub", "Actions"], W / 2, 170, 46, tt, 0.0, 0.1)
        for i, (lab, tm) in enumerate([("Machine 1", CFG["shift1"]), ("Machine 2", CFG["shift2"])]):
            x = 360 + i * 840; st = 0.3 + i * 1.6; aa = fade(tt, st, 0.4); ps = pop(tt, st, 0.5)
            ctx.save(); ctx.translate(x + 180, 450); ctx.scale(ps, ps)
            panel(ctx, -180, -150, 360, 300, alpha=aa)
            if i == 0 and tt > 1.2:
                off = fade(tt, 2.2, 0.6)
                ctx.set_source_rgba(0, 0, 0, 0.45 * off); rrect(ctx, -180, -150, 360, 300, 18); ctx.fill()
            text(ctx, lab, 0, -80, 36, TXT, aa, SANS, True, "center")
            text(ctx, tm, 0, 10, 40, AMBER, aa, MONO, True, "center")
            text(ctx, ["first shift", "same run, resumed"][i], 0, 80, 24, MUTED, aa, SANS, False, "center")
            ctx.restore()
        pa = fade(tt, 1.0, 0.4)
        prog = ease((tt - 1.0) / 1.2)
        ctx.set_source_rgba(*AMBER, 0.5 * pa); ctx.set_line_width(4); ctx.move_to(760, 450); ctx.line_to(lerp(760, 1150, prog), 450); ctx.stroke()
        if prog >= 1:
            ctx.move_to(1130, 435); ctx.line_to(1152, 450); ctx.line_to(1130, 465); ctx.stroke()
        px = lerp(760, 1150, ((tt * 0.8) % 1.0)) if tt > 2.2 else lerp(760, 1150, prog)
        ctx.set_source_rgba(*AMBER, pa); ctx.arc(px, 450, 9, 0, 6.283); ctx.fill()
        text(ctx, "state + checkpoints", 955, 495, 22, MUTED, pa, SANS, False, "center")
        text(ctx, f"handoff {CFG['handoff']}", 955, 422, 28, AMBER, pa, MONO, True, "center")
        la, ldy = rise(ctx, tt, 2.8, 0.5, 40)
        panel(ctx, 360, 660 + ldy, 1200, 90, alpha=la)
        text(ctx, f'run.log  {CFG["handoff_line"]}', 400, 717 + ldy, 26, AMBER, la, MONO)
        ctx.restore()
    caption(ctx, "s6", t)

def s7(ctx, t, d):
    background(ctx, t)
    L = T["s7"]["lines"]
    a = fade(t, 0, 0.4)
    # full-width before/after wipe
    sx, sy, sw = 330, 150, 1260; sh = 1080 * sw / 1920
    wipe_t = 0.4; wp = ease((t - wipe_t) / 1.6)
    ctx.save(); camera(ctx, t, L[2]["start"], 0.04)
    window(ctx, sx, sy - 50, sw, 50 + sh, "crumbandco.example", a)
    draw_image(ctx, "before-index.png", sx, sy, sw, a, 1080)
    for rule, X, Y, BW, BH in issue_boxes("before-index.html", sx, sy, sw):
        draw_box(ctx, rule, X, Y, BW, BH, a, False, t)
    cut = sx + sw * (1 - wp)
    ctx.save(); ctx.rectangle(cut, sy, sx + sw - cut, sh); ctx.clip()
    draw_image(ctx, "after-index.png", sx, sy, sw, a, 1080); ctx.restore()
    if 0 < wp < 1 or t < wipe_t + 1.8:
        ctx.set_source_rgba(*AMBER, a); ctx.rectangle(cut - 3, sy, 6, sh); ctx.fill()
        ctx.arc(cut, sy + sh / 2, 18, 0, 6.283); ctx.fill()
    text(ctx, "BEFORE", sx + 20, sy + sh + 50, 26, RED, a * (1 - wp * 0.7), SANS, True)
    text(ctx, "AFTER", sx + sw - 20, sy + sh + 50, 26, GREEN, a * wp, SANS, True, "right")
    ctx.restore()
    gs = L[1]["start"]; ga = fade(t, gs, 0.3) * (1 - fade(t, L[2]["start"], 0.3))
    if ga > 0:
        ctx.set_source_rgba(0.02, 0.03, 0.07, 0.7 * ga); ctx.paint()
        morph = ease((t - gs - 0.6) / 0.5)
        col = tuple(lerp(RED[i], GREEN[i], morph) for i in range(3))
        ps = 1 + 0.15 * math.sin(clamp((t - gs - 0.6) / 0.5) * math.pi)
        badge(ctx, W / 2, 460, "D" if morph < 0.5 else "A", col, ps, ga, sub="68  →  100")
    pa = fade(t, L[2]["start"], 0.3) * (1 - fade(t, L[3]["start"], 0.3))
    if pa > 0:
        ctx.set_source_rgba(0.02, 0.03, 0.07, 0.6 * pa); ctx.paint()
        _, dy = rise(ctx, t, L[2]["start"], 0.6, 120)
        ctx.save(); ctx.translate(0, dy)
        panel(ctx, 460, 330, 1000, 300, alpha=pa)
        rrect(ctx, 500, 375, 110, 40, 20); ctx.set_source_rgba(*GREEN, pa); ctx.fill()
        text(ctx, "Open", 555, 403, 22, (0.02, 0.1, 0.05), pa, SANS, True, "center")
        text(ctx, "#1", 630, 405, 28, MUTED, pa, SANS, True)
        text(ctx, "Nightlight: 8 accessibility fixes", 500, 480, 40, TXT, pa, SANS, True)
        text(ctx, "for Crumb & Co demo", 500, 530, 40, TXT, pa, SANS, True)
        n = counter(8, t, L[2]["start"] + 0.4, 1.0)
        text(ctx, f"nightlight/crumb-co-demo → main   |   {n} commits, each verified", 500, 590, 22, MUTED, pa, MONO)
        ctx.restore()
    qa = fade(t, L[3]["start"], 0.3)
    if qa > 0:
        ctx.set_source_rgba(0.02, 0.03, 0.07, 0.6 * qa); ctx.paint()
        _, dy = rise(ctx, t, L[3]["start"], 0.6, 120)
        ctx.save(); ctx.translate(0, dy)
        panel(ctx, 420, 300, 1080, 380, alpha=qa)
        text(ctx, "redoxwork.github.io  (audit-only)", 460, 370, 30, TXT, qa, SANS, True)
        text(ctx, "Needs human", 460, 430, 24, AMBER, qa, SANS, True)
        for i, (r, why) in enumerate([("broken-external-link", "needs human verification"), ("heading-order", "not on the safe-fix list")]):
            ia = fade(t, L[3]["start"] + 0.5 + i * 0.3, 0.3) * qa
            text(ctx, f"•  {r}", 480, 500 + i * 60, 26, TXT, ia, MONO)
            text(ctx, why, 1460, 500 + i * 60, 22, MUTED, ia, SANS, False, "right")
        text(ctx, "no changes made: left for me to decide", 460, 640, 24, GREEN, fade(t, L[4]["start"], 0.5) * qa, SANS, True)
        ctx.restore()
    caption(ctx, "s7", t)

def s8(ctx, t, d):
    background(ctx, t, glow=1.0)
    L = T["s8"]["lines"]
    end_t = L[2]["start"]
    if t < end_t:
        a = fade(t, 0, 0.4) * (1 - fade(t, end_t - 0.35, 0.35))
        hh = mins_to_hhmm(lerp(23 * 60 + 40, 31 * 60, ease(t / 2.0)))
        clock(ctx, 1760, 92, hh, a, 44)
        ctx.save(); camera(ctx, t, end_t, 0.05)
        _, dy = rise(ctx, t, 0.1, 0.7, 200)
        window(ctx, 260, 110 + dy, 1400, 760, "MORNING_REPORT.html", a)
        if os.path.exists(f"{A}/{CFG['report_shot']}"):
            s_ = img(CFG["report_shot"]); full = s_.get_height() * 1396 / s_.get_width()
            scrollpx = lerp(0, min(520, max(0, full - 710)), smooth((t - 1.8) / (end_t - 2.8)))
            ctx.save(); ctx.rectangle(262, 160 + dy, 1396, 708); ctx.clip()
            ctx.translate(262, 160 + dy - scrollpx); sc = 1396 / s_.get_width(); ctx.scale(sc, sc)
            ctx.set_source_surface(s_, 0, 0); ctx.paint_with_alpha(a); ctx.restore()
        else:
            text(ctx, "morning report goes here after the real run", W / 2, 500, 36, MUTED, a, SANS, False, "center")
        ctx.restore()
    else:
        tt = t - end_t
        moon(ctx, t, W / 2, 250, fade(tt, 0, 1.0) * 0.8)
        words_in(ctx, ["Nightlight"], W / 2, 520, 140, tt, 0.0, 0.1)
        words_in(ctx, ["You", "sleep.", "It", "ships."], W / 2, 625, 58, t, L[3]["start"], 0.18, AMBER)
        text(ctx, "Built with Tirion + Omega   |   gated by SonarQube", W / 2, 730, 28, MUTED, fade(t, L[3]["start"] + 0.8, 0.5), SANS, False, "center")
        text(ctx, "github.com/Redoxwork/nightlight", W / 2, 780, 26, MUTED, fade(t, L[3]["start"] + 1.0, 0.5), MONO, False, "center")
        # light sweep over the wordmark
        sw = ((tt - 0.6) % 4.0) / 1.2
        if 0 < sw < 1:
            g = cairo.LinearGradient(W / 2 - 500 + 1000 * sw - 120, 0, W / 2 - 500 + 1000 * sw + 120, 0)
            g.add_color_stop_rgba(0, 1, 1, 1, 0); g.add_color_stop_rgba(0.5, 1, 1, 1, 0.18); g.add_color_stop_rgba(1, 1, 1, 1, 0)
            ctx.set_source(g); ctx.rectangle(W / 2 - 520, 400, 1040, 160); ctx.fill()
    caption(ctx, "s8", t)

SCENES = {"s1": s1, "s2": s2, "s3": s3, "s4": s4, "s5": s5, "s6": s6, "s7": s7, "s8": s8}

def frame(sid, t):
    surf = cairo.ImageSurface(cairo.FORMAT_RGB24, W, H); ctx = cairo.Context(surf)
    ctx.set_antialias(cairo.ANTIALIAS_GRAY)
    SCENES[sid](ctx, t, T[sid]["dur"])
    # scene fade in/out
    d = T[sid]["dur"]
    e_in = fade(t, 0, 0.3); e_out = clamp((t - (d - 0.25)) / 0.25)
    if e_in < 1 or e_out > 0:
        out = cairo.ImageSurface(cairo.FORMAT_RGB24, W, H); c2 = cairo.Context(out)
        c2.set_source_rgb(*BG1); c2.paint()
        z = (1.06 - 0.06 * e_in) * (1 + 0.08 * e_out)
        c2.translate(W / 2, H / 2); c2.scale(z, z); c2.translate(-W / 2, -H / 2)
        c2.set_source_surface(surf, 0, 0); c2.paint_with_alpha(min(e_in, 1 - e_out * 0.9))
        return out
    return surf

def still(sid, t, path):
    frame(sid, t).write_to_png(path)

def render(sid):
    d = T[sid]["dur"]; n = int(round(d * FPS)); tmp = f"{OUT}/{sid}.tmp.mp4"
    p = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgra", "-s", f"{W}x{H}",
                          "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                          "-pix_fmt", "yuv420p", "-r", str(FPS), tmp], stdin=subprocess.PIPE)
    for i in range(n):
        p.stdin.write(bytes(frame(sid, i / FPS).get_data()))
    p.stdin.close(); p.wait()
    if p.returncode == 0: os.replace(tmp, f"{OUT}/{sid}.mp4")
    print(sid, "done", n, "frames")

if __name__ == "__main__":
    if sys.argv[1] == "still":
        still(sys.argv[2], float(sys.argv[3]), sys.argv[4])
    else:
        for sid in sys.argv[1:]: render(sid)
