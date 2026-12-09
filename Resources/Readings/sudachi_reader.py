"""Offline ruby and vocabulary annotations over UTF-8 stdin/stdout. Offsets are UTF-16."""
import csv
import json
from pathlib import Path
import re
import sys

from sudachipy import dictionary, tokenizer

HAN = re.compile(r"[㐀-䶿一-鿿々𠀀-𯨟]")
CONTEXT = {
    "行っ": [(r"(駅|学校|病院|会社|公園|店|東京|京都|家|旅行|買い物)(へ|に)$", "いっ"),
            (r"(会議|調査|試験|実験|検査|手術|練習|授業|選挙|式典|研究)を$", "おこなっ")],
    "開く": [(r"(扉|ドア|窓|門|蓋|ふた|店)が$", "あく"),
            (r"(扉|ドア|窓|門|蓋|ふた|本|傘|会議|会|店|口|目)を$", "ひらく"),
            (r"(会議|会|店|花|花びら)が$", "ひらく")],
}
# Shikken's で is a noun ("outflow"); と is the conditional particle.
SHIKKEN_POS = {"で": ("名詞",), "と": ("助詞", "接続助詞")}

def size(text):
    return len(text.encode("utf-16-le")) // 2

def hiragana(text):
    return ''.join(chr(ord(c)-96) if 'ァ' <= c <= 'ヶ' else c for c in text)

def jlpt_index(lexicon):
    # PyInstaller resolves __file__ inside the bundled data directory.
    root = Path(__file__).resolve().parent
    if not getattr(sys, "frozen", False):
        root = root.parent
    directory = root / "JLPT"
    levels = {}
    prefixes = set()
    for level in range(5, 0, -1):
        with (directory / f"shikken-jlpt-n{level}-en.csv").open(encoding="utf-8-sig", newline="") as source:
            for row in csv.DictReader(line for line in source if not line.startswith("#")):
                word, reading = row["word"], hiragana(row["reading"])
                levels.setdefault((word, reading), set()).add(level)
                prefixes.update(word[:end] for end in range(1, len(word)))

    normalized = {}
    canonical = {}
    for (word, reading), grades in levels.items():
        pos = SHIKKEN_POS.get(word, ())
        aliases = {entry.normalized_form() for entry in lexicon.lookup(word)
                   if entry.dictionary_form() == word and hiragana(entry.reading_form()) == reading
                   and entry.part_of_speech()[:len(pos)] == pos}
        # A spelling can stand for several different words. Keep their explicit rows distinct.
        aliases = {alias for alias in aliases if alias != word and levels.get((alias, reading), grades) == grades}
        if len(aliases) == 1:
            alias = aliases.pop()
            canonical[(word, reading)] = alias
            normalized.setdefault((alias, reading), set()).update(grades)
    return levels, canonical, normalized, prefixes

def jlpt_spans(fragment, words, offset, index):
    levels, canonical, normalized, prefixes = index
    spans = []
    positions = [offset]
    for word in words:
        positions.append(positions[-1] + size(word.surface()))
    for i, word in enumerate(words):
        surface = word.surface()
        if not surface:
            continue
        matches = None
        if not word.is_oov():
            lemma = word.dictionary_form_morpheme()
            reading = hiragana(lemma.reading_form())
            spelling = word.normalized_form()
            pos = word.part_of_speech()
            if lemma.surface() == "開く":
                before = fragment[max(0, word.begin()-20):word.begin()]
                reading = next((r for p, r in CONTEXT["開く"] if re.search(p, before)), reading)
            elif lemma.surface() == "言う" and reading == "ゆう":
                reading = "いう"
            if lemma.surface() == surface:
                candidates = [(surface, reading)]
            else:
                candidates = [(surface, hiragana(word.reading_form())), (lemma.surface(), reading)]
            for key in candidates:
                expected = SHIKKEN_POS.get(key[0], ())
                if key in levels and pos[:len(expected)] == expected and canonical.get(key, spelling) == spelling:
                    matches = levels[key]
                    break
            if not matches:
                key = (spelling, reading)
                expected = SHIKKEN_POS.get(spelling, ())
                matches = (levels.get(key) if pos[:len(expected)] == expected else None) or normalized.get(key)
        if matches:
            spans.append(dict(start=positions[i], end=positions[i+1], levels=sorted(matches)))

        # Some Shikken expressions, such as すみません, contain several morphemes.
        spelling, reading, end = surface, word.reading_form(), i + 1
        while spelling in prefixes and end < len(words):
            spelling += words[end].surface()
            reading += words[end].reading_form()
            end += 1
            matches = levels.get((spelling, hiragana(reading)))
            if matches:
                spans.append(dict(start=positions[i], end=positions[end], levels=sorted(matches)))
    return spans

def annotate(text, include_jlpt=False):
    lexicon = dictionary.Dictionary(dict="core")
    engine = lexicon.tokenizer()
    jlpt = jlpt_index(lexicon) if include_jlpt else None
    notes = []
    vocabulary = []
    offset = 0
    # Sudachi has a byte limit per call. Keep ordinary sentences intact.
    for fragment in re.findall(r"[^。！？\n]{1,4000}[。！？\n]?|[。！？\n]", text):
        words = engine.tokenize(fragment, tokenizer.Tokenizer.SplitMode.C)
        if jlpt:
            vocabulary.extend(jlpt_spans(fragment, words, offset, jlpt))
        for word in words:
            surface = word.surface()
            start = offset
            offset += size(surface)
            if word.is_oov() or not HAN.search(surface):
                continue
            kana = hiragana(word.reading_form())
            if surface in CONTEXT and (surface != '行っ' or fragment[word.end():word.end()+1] in ('て','た')):
                before = fragment[max(0,word.begin()-20):word.begin()]
                chosen = next((r for p,r in CONTEXT[surface] if re.search(p,before)), None)
                if chosen:
                    kana = chosen
                else:
                    continue
            if not re.fullmatch(r'[ぁ-ゖゝゞー]+', kana):
                continue
            while surface and kana and surface[-1] == kana[-1]:
                surface, kana = surface[:-1], kana[:-1]
            while surface and kana and surface[0] == kana[0]:
                start += size(surface[0])
                surface, kana = surface[1:], kana[1:]
            if surface and kana:
                notes.append(dict(start=start, surface=surface, kana=kana))
    return dict(readings=notes, jlpt=vocabulary) if include_jlpt else notes

if __name__ == '__main__':
    data = sys.stdin.buffer.read().decode('utf8')
    result = annotate(data, include_jlpt="--annotations" in sys.argv[1:])
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode('utf8'))
