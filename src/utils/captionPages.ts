// Offsets refer to the unchanged transcript. A page inside one long utterance
// is a reading aid. It has no word timestamps.
export interface CaptionCue { end: number; endMs: number }
export interface CaptionPage { text: string; startMs: number }

// One synthesized clip may include a short introductory sentence followed
// by a longer one. Preserve that grouping if both texts have the same breaks.
function parts(text: string, cues: CaptionCue[], english: string) {
  if (text === english) return cues
  const ends = Array.from(text.matchAll(/[。？！；!?]+[”’」』）]*/gu), m => m.index! + m[0].length)
  if (ends.at(-1) !== text.length) ends.push(text.length)
  if (ends.length === cues.length) return cues.map((cue,i)=>({end:ends[i],endMs:cue.endMs}))
  let consumed = 0
  const grouped = cues.map(({end,endMs},i) => {
    const phrase = english.slice(cues[i-1]?.end ?? 0,end)
    consumed += 1 + (phrase.match(/[.!?;]+["'”’)]*\s+(?=\S)/gu)?.length ?? 0)
    return {end:ends[consumed-1],endMs}
  })
  // Avoid inventing sentence matches when a translator merged or split them.
  return consumed === ends.length ? grouped : [{end:text.length,endMs:cues.at(-1)!.endMs}]
}

function weight(text: string) {
  // A word, a number or one CJK glyph. Keep long unbroken words pageable.
  const words = text.match(/[a-zA-Z0-9'’-]{1,12}|[^\s]/gu) ?? []
  return words.length
}

// A missing timing map (e.g. an older server) can still support auto-reading.
export function captionPages(text: string, english: string, cues: CaptionCue[] | undefined,
    fits: (sample: string) => boolean, followEnglish = false): CaptionPage[] {
  const single = [{text,startMs:0}]
  if (!text || (!followEnglish && fits(text))) return single
  const valid = Array.isArray(cues) && cues.length > 0 && cues.at(-1)?.end === english.length &&
    cues.every((p,i) => p && Number.isInteger(p.end) && Number.isFinite(p.endMs) &&
      p.end > (cues[i-1]?.end ?? 0) && p.endMs > (cues[i-1]?.endMs ?? 0))
  // Before the terminal audio packet, prefer the same natural breaks so
  // the opening page does not shrink abruptly when timings arrive.
  const map: CaptionCue[] = valid ? cues : []
  if (!valid) {
    for (const boundary of english.matchAll(/.{10,}?[.?!;](?=\s)/gsu)) {
      const end=boundary.index!+boundary[0].length
      map.push({end,endMs:weight(english.slice(0,end))*340})
    }
    map.push({end:english.length,endMs:Math.max(2500,weight(english)*340)})
  }
  const ranges = parts(text, map, english)
  const pages: CaptionPage[] = []
  let offset = 0
  let time = 0
  for (const {end, endMs} of ranges) {
    const phrase = text.slice(offset,end).trim()
    const chars = Array.from(phrase)
    const total = Math.max(1, weight(phrase))
    let from = 0
    while (from < chars.length) {
      let lo = from + 1, hi = chars.length
      const slice = (to:number) => chars.slice(from,to).join('').trim()
      if (fits(slice(hi))) lo = hi
      while (lo < hi) {
        const mid = Math.ceil((lo+hi)/2)
        if (fits(slice(mid))) lo = mid
        else hi = mid-1
      }
      if (lo < chars.length) {
        // Prefer an actual pause. Don't strand a word or a punctuation mark
        // on the next line just to fill up this one.
        const floor = from + Math.ceil((lo-from)*0.48)
        let space = 0
        for (let j=lo; j>=floor; j--) {
          if (/[。、！？；]/u.test(chars[j-1]) ||
              (/[.!?;]/.test(chars[j-1]) && /\s/.test(chars[j]))) {lo=j;space=0;break}
          if (!space && /\s/.test(chars[j])) space=j
        }
        if (space) lo=space
        else if (/[。？！：；，、”]/u.test(chars[lo]) && lo>from+1) lo--
      }
      const portion = weight(chars.slice(0,from).join('')) / total
      pages.push({text:slice(lo),startMs:time + (endMs-time)*portion})
      from = lo
      while (from < chars.length && /\s/.test(chars[from])) from++
    }
    time = endMs
    offset = end
  }
  return pages.length ? pages : single
}

export function pageIndex(pages: CaptionPage[], clockMs: number, completed: boolean) {
  if (completed) return pages.length-1
  let i = 0
  while (i+1<pages.length && clockMs >= pages[i+1].startMs) i++
  return i
}
