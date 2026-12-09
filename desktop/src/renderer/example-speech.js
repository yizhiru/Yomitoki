(function (root) {
  function meikyoExampleSpeech(example, heading, term) {
    const hira = text => text.replace(/[ァ-ヶ]/g, char => String.fromCharCode(char.charCodeAt(0) - 0x60));
    const headingReading = heading.split(/[［⟨（(]/u, 1)[0].trim();
    const ending = /・([ぁ-ゖァ-ヺ]+)$/u.exec(headingReading)?.[1];
    const endingKana = hira(ending ?? (/⟨[自他]?[上下]一⟩/u.test(heading) ? 'る' : ''));
    const spelling = endingKana && [term.text, term.reading].find(form => hira(form).endsWith(endingKana));
    const stem = spelling ? spelling.slice(0, -endingKana.length) : undefined;
    return example.replace(/(\p{Nd}\s*[~～〜]\s*(?=\p{Nd}))|[~～〜](・(?=[ぁ-ゖァ-ヺ]))?/gu,
      (marker, range, dot) => range ? marker : dot && stem !== undefined ? stem : term.text + (dot ?? ''));
  }
  if (typeof module !== 'undefined') module.exports = { meikyoExampleSpeech };
  else root.meikyoExampleSpeech = meikyoExampleSpeech;
})(globalThis);
