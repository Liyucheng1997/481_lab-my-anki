"""从本机 Anki 集合导出意大利语「外语单词四技能」数据。

用法:  python -X utf8 tools/export_anki.py
输出:  data/notes.json   全部单词（按 Anki 新卡顺序）
       media/            用到的音频（原样）和图片（压成 WebP）

只读：先把 collection.anki2 复制到临时目录再读，不会改动 Anki 的数据。
"""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

from PIL import Image

PROFILE = os.path.join(os.environ["APPDATA"], "Anki2", "账户 1")
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DATA = os.path.join(ROOT, "data")
OUT_MEDIA = os.path.join(ROOT, "media")
NOTETYPE = "外语单词四技能"
LANGUAGE = "意大利语"
IMG_MAX = 900  # 图片最长边（像素）


def sound(field):
    m = re.search(r"\[sound:([^\]]+)\]", field)
    return m.group(1) if m else ""


def image(field):
    m = re.search(r'src="([^"]+)"', field)
    return m.group(1) if m else ""


def convert_image(job):
    src, dst = job
    if os.path.exists(dst):
        return
    with Image.open(src) as im:
        im = im.convert("RGBA" if im.mode in ("RGBA", "LA", "P") else "RGB")
        im.thumbnail((IMG_MAX, IMG_MAX), Image.LANCZOS)
        im.save(dst, "WEBP", quality=80, method=4)


def main():
    os.makedirs(OUT_DATA, exist_ok=True)
    os.makedirs(OUT_MEDIA, exist_ok=True)
    tmp = tempfile.mkdtemp()
    col = os.path.join(tmp, "col.anki2")
    shutil.copy(os.path.join(PROFILE, "collection.anki2"), col)
    db = sqlite3.connect(col)
    db.create_collation("unicase", lambda a, b: (a.lower() > b.lower()) - (a.lower() < b.lower()))
    (mid,) = db.execute("select id from notetypes where name=?", (NOTETYPE,)).fetchone()

    # 新卡顺序：取阅读卡（ord 0）的位置；已复习过的卡位置保存在 data.pos 里
    pos = {}
    for nid, ctype, due, data in db.execute("select nid,type,due,data from cards where ord=0"):
        if ctype == 0:
            pos[nid] = due
        else:
            try:
                pos[nid] = json.loads(data or "{}").get("pos", 10**9)
            except ValueError:
                pos[nid] = 10**9

    media_dir = os.path.join(PROFILE, "collection.media")
    notes, audio, img_jobs, missing = [], set(), [], []
    rows = db.execute("select id,flds from notes where mid=?", (mid,)).fetchall()
    rows.sort(key=lambda r: (pos.get(r[0], 10**9), r[0]))
    for nid, flds in rows:
        f = flds.split("\x1f")
        (word, zh, img, snd, lang, wtype, cat, ipa, ex, ex_zh, ex_snd, hook) = (f + [""] * 12)[:12]
        if lang != LANGUAGE:
            continue
        img_src, img_out = image(img), ""
        if img_src:
            if os.path.exists(os.path.join(media_dir, img_src)):
                img_out = "i_" + hashlib.sha1(img_src.encode("utf8")).hexdigest()[:14] + ".webp"
                img_jobs.append((os.path.join(media_dir, img_src), os.path.join(OUT_MEDIA, img_out)))
            else:
                missing.append(img_src)
        a1, a2 = sound(snd), sound(ex_snd)
        for a in (a1, a2):
            if a and os.path.exists(os.path.join(media_dir, a)):
                audio.add(a)
            elif a:
                missing.append(a)
        notes.append({
            "id": nid, "w": word, "zh": zh, "img": img_out, "a": a1, "type": wtype,
            "cat": cat, "ipa": ipa, "ex": ex, "exZh": ex_zh, "exA": a2, "hook": hook,
        })

    for a in sorted(audio):
        dst = os.path.join(OUT_MEDIA, a)
        if not os.path.exists(dst):
            shutil.copy(os.path.join(media_dir, a), dst)
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(convert_image, img_jobs))

    with open(os.path.join(OUT_DATA, "notes.json"), "w", encoding="utf8") as fh:
        json.dump({"language": LANGUAGE, "notes": notes}, fh, ensure_ascii=False, separators=(",", ":"))
    db.close()
    shutil.rmtree(tmp, ignore_errors=True)
    size = sum(os.path.getsize(os.path.join(OUT_MEDIA, x)) for x in os.listdir(OUT_MEDIA))
    print(f"notes={len(notes)} audio={len(audio)} images={len(img_jobs)} "
          f"missing={len(missing)} media={size / 1e6:.1f}MB")


if __name__ == "__main__":
    sys.exit(main())
