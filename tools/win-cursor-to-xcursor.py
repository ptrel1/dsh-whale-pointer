#!/usr/bin/env python3
"""win-cursor-to-xcursor.py — 把 Windows 光标包（.cur / .ani）转成 Linux Xcursor 主题。

用法:
    python3 win-cursor-to-xcursor.py <源目录> --theme <主题名> [--sizes 24,32,48,64,96]
                                    [--out ~/.local/share/icons] [--inherit Oxygen_White]

要装： python3 + Pillow，  xcursorgen（Arch: xorg-xcursorgen）

说明:
  - .cur  单帧（多尺寸）→ 直接出多档
  - .ani  RIFF ACON：帧在 LIST/fram 的 'icon' 里（每帧是一个 .cur），
          anih.dispRate 单位是 jiffy（1/60 秒）→ delay_ms = rate*1000/60
  - 热点来自每帧 .cur 的 ICONDIRENTRY
  - 生成 PNG 后写 xcursorgen 配置（每行 `size xhot yhot png [delay_ms]`）；
    同一 size 多行 = 动画帧
  - 输出 ~/.local/share/icons/<主题名>/cursors/* + index.theme，
    并软链到 ~/.icons/<主题名>（plasma-apply-cursortheme 只在那儿找）
"""
import argparse
import os
import struct
import subprocess
import sys

from PIL import Image

# Windows 光标角色（中文 / 英文文件名）→ 对应的 Xcursor 名字。
# 找不到映射的角色会被跳过（并打印提示）。
ROLE_NAMES = {
    # 中文（Windows 中文版 .ani/.cur 命名）
    '正常选择':        ['left_ptr', 'default', 'arrow', 'top_left_arrow', 'left-arrow'],
    '链接选择':        ['pointer', 'hand', 'hand2', 'pointing_hand', 'link',
                        'e29285e634086352946a0e7090d73106'],
    '文本选择':        ['xterm', 'text', 'ibeam'],
    '忙':              ['wait', 'watch'],
    '后台运行':        ['progress', 'left_ptr_watch', 'half-busy'],
    '不可用':          ['not-allowed', 'forbidden', 'crossed_circle', 'no-drop'],
    '精确选择':        ['crosshair', 'tcross', 'cross', 'plus'],
    '移动':            ['fleur', 'size_all', 'size-all', 'move', 'all-scroll'],
    '水平调整大小':     ['sb_h_double_arrow', 'ew-resize', 'e-resize', 'w-resize',
                        'col-resize', 'split_h', 'size-hor', 'size_hor', 'h_double_arrow'],
    '垂直调整大小':     ['sb_v_double_arrow', 'ns-resize', 'n-resize', 's-resize',
                        'row-resize', 'split_v', 'size-ver', 'size_ver', 'v_double_arrow'],
    '沿对角线调整大小 1': ['top_left_corner', 'nw-resize', 'se-resize', 'nwse-resize',
                          'size_fdiag', 'size-fdiag'],
    '沿对角线调整大小 2': ['top_right_corner', 'bottom_left_corner', 'ne-resize',
                          'sw-resize', 'nesw-resize', 'size_bdiag', 'size-bdiag'],
    # 英文（常见 Windows 光标方案文件名）
    'arrow':   ['left_ptr', 'default', 'arrow', 'top_left_arrow', 'left-arrow'],
    'normal':  ['left_ptr', 'default', 'arrow', 'top_left_arrow', 'left-arrow'],
    'hand':    ['pointer', 'hand', 'hand2', 'pointing_hand', 'link',
                'e29285e634086352946a0e7090d73106'],
    'link':    ['pointer', 'hand', 'hand2', 'pointing_hand', 'link'],
    'ibeam':   ['xterm', 'text', 'ibeam'],
    'text':    ['xterm', 'text', 'ibeam'],
    'busy':    ['wait', 'watch'],
    'wait':    ['wait', 'watch'],
    'working': ['progress', 'left_ptr_watch', 'half-busy'],
    'appstart': ['progress', 'left_ptr_watch', 'half-busy'],
    'cross':   ['crosshair', 'tcross', 'cross', 'plus'],
    'crosshair': ['crosshair', 'tcross', 'cross', 'plus'],
    'move':    ['fleur', 'size_all', 'size-all', 'move', 'all-scroll'],
    'sizeall': ['fleur', 'size_all', 'size-all', 'move', 'all-scroll'],
    'sizewe':  ['sb_h_double_arrow', 'ew-resize', 'e-resize', 'w-resize',
                'col-resize', 'split_h', 'size-hor', 'size_hor', 'h_double_arrow'],
    'sizens':  ['sb_v_double_arrow', 'ns-resize', 'n-resize', 's-resize',
                'row-resize', 'split_v', 'size-ver', 'size_ver', 'v_double_arrow'],
    'sizenwse': ['top_left_corner', 'nw-resize', 'se-resize', 'nwse-resize',
                 'size_fdiag', 'size-fdiag'],
    'sizenesw': ['top_right_corner', 'bottom_left_corner', 'ne-resize',
                 'sw-resize', 'nesw-resize', 'size_bdiag', 'size-bdiag'],
    'no':      ['not-allowed', 'forbidden', 'crossed_circle', 'no-drop'],
    'unavailable': ['not-allowed', 'forbidden', 'crossed_circle', 'no-drop'],
    'help':    ['help', 'question_arrow'],
    'pin':     ['dnd-pin'],          # 非标准，可忽略
    'person':  ['dnd-person'],       # 非标准，可忽略
    'up':      ['up-arrow', 'center_ptr'],
    'pen':     ['pencil'],
}


# ---------- Windows 光标解析 ----------

def _decode_cur(buf):
    """一个 .cur 文件 → (Image RGBA, (hotx, hoty))"""
    cnt = struct.unpack('<H', buf[4:6])[0]
    # 取一张就行：优先最大的
    best = None
    for i in range(cnt):
        w, h, _cc, _rsv, hx, hy, size, off = struct.unpack('<BBBBHHII', buf[6 + i * 16:6 + (i + 1) * 16])
        w = w or 256
        h = h or 256
        if best is None or w > best[0]:
            best = (w, h, hx, hy, size, off)
    w, h, hx, hy, size, off = best
    data = buf[off:off + size]
    if data[:4] == b'\x89PNG':
        im = Image.open(__import__('io').BytesIO(data)).convert('RGBA')
    else:
        # BITMAPINFOHEADER：biHeight 是 2 倍（XOR + AND mask），32bpp 为 BGRA 自下而上
        px = data[40:40 + w * h * 4]
        im = Image.frombuffer('RGBA', (w, h), px, 'raw', 'BGRA', 0, 1).transpose(Image.FLIP_TOP_BOTTOM)
    return im, (hx, hy)


def _ani_frames(path):
    """RIFF ACON → (frames[bytes(cur)], delay_ms)"""
    d = open(path, 'rb').read()
    assert d[:4] == b'RIFF' and d[8:12] == b'ACON', f'不是 .ani: {path}'
    p, frames, disp = 12, [], 3
    while p + 8 <= len(d):
        cid = d[p:p + 4]
        sz = struct.unpack('<I', d[p + 4:p + 8])[0]
        off = p + 8
        if cid == b'anih':
            disp = struct.unpack('<9I', d[off:off + 36])[7]   # iDispRate (jiffies)
        if cid == b'LIST' and d[off:off + 4] == b'fram':
            q = off + 4
            while q + 8 <= off + sz:
                sid = d[q:q + 4]
                ssz = struct.unpack('<I', d[q + 4:q + 8])[0]
                if sid == b'icon':
                    frames.append(d[q + 8:q + 8 + ssz])
                q += 8 + ssz + (ssz & 1)
        p += 8 + sz + (sz & 1)
    return frames, max(10, int(disp * 1000 / 60))


def _role_key(fname):
    """从文件名取角色 key（去掉扩展名；'沿对角线调整大小 1' 这类直接查表）"""
    base = os.path.splitext(os.path.basename(fname))[0].strip()
    if base in ROLE_NAMES:
        return base
    low = base.lower()
    for k in ROLE_NAMES:
        if k.lower() == low:
            return k
    return None


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src', help='源目录（放 .cur / .ani 的）')
    ap.add_argument('--theme', required=True, help='主题名（没有空格）')
    ap.add_argument('--sizes', default='24,32,48,64,96')
    ap.add_argument('--out', default=os.path.expanduser('~/.local/share/icons'))
    ap.add_argument('--inherit', default='Oxygen_White',
                    help='index.theme 的 Inherits（没覆盖的光标回落到它）')
    ap.add_argument('--work', default='/tmp/xcursor-work', help='中间 PNG/cfg 目录')
    args = ap.parse_args()

    sizes = [int(s) for s in args.sizes.split(',') if s.strip()]
    theme = os.path.join(args.out, args.theme)
    cursors = os.path.join(theme, 'cursors')
    os.makedirs(cursors, exist_ok=True)
    os.makedirs(args.work, exist_ok=True)

    done = 0
    for sidx, f in enumerate(sorted(os.listdir(args.src))):
        if not f.endswith(('.ani', '.cur')):
            continue
        role = _role_key(f)
        names = ROLE_NAMES.get(role) if role else None
        if not names:
            print(f'  skip {f}（无映射）')
            continue

        # 取帧
        if f.endswith('.ani'):
            frames, delay = _ani_frames(os.path.join(args.src, f))
            imgs = [_decode_cur(fr) for fr in frames]
        else:
            im, hot = _decode_cur(open(os.path.join(args.src, f), 'rb').read())
            imgs, delay = [(im, hot)], None

        rd = os.path.join(args.work, f'r{sidx}')      # 目录名不能有空格（xcursorgen 按空白切分）
        os.makedirs(rd, exist_ok=True)
        cfg = os.path.join(rd, 'xcursor.cfg')
        with open(cfg, 'w') as fh:
            for i, (im, hot) in enumerate(imgs):
                for s in sizes:
                    im2 = im if s == im.width else im.resize((s, s), Image.LANCZOS)
                    png = os.path.join(rd, f'{s}_{i}.png')
                    im2.save(png)
                    hx = round(hot[0] * s / im.width)
                    hy = round(hot[1] * s / im.height)
                    line = f'{s} {hx} {hy} {png}'
                    if delay:
                        line += f' {delay}'
                    fh.write(line + '\n')

        for nm in names:
            subprocess.run(['xcursorgen', cfg, os.path.join(cursors, nm)], check=True)
        done += 1
        print(f'  {f} → {len(imgs)} 帧' + (f' × {delay}ms' if delay else '') + f' → {len(names)} 个名字')

    with open(os.path.join(theme, 'index.theme'), 'w') as fh:
        fh.write('[Icon Theme]\n'
                 f'Name={args.theme}\n'
                 f'Comment=Converted Windows cursor theme\n'
                 f'Inherits={args.inherit}\n')

    # plasma-apply-cursortheme 只认 ~/.icons
    link = os.path.expanduser(f'~/.icons/{args.theme}')
    os.makedirs(os.path.dirname(link), exist_ok=True)
    if os.path.islink(link) or os.path.exists(link):
        os.remove(link)
    os.symlink(theme, link)

    print(f'\n✅ 主题 {args.theme} → {theme}（{done} 个角色）')
    print(f'  应用： plasma-apply-cursortheme {args.theme}')
    print('  改大小：改 ~/.config/kcminputrc [Mouse] cursorSize，然后切一次主题才生效')


if __name__ == '__main__':
    sys.exit(main())
