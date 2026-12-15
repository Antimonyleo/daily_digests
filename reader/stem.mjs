// The Snowball English (Porter2) stemmer, as snowballstemmer 3.1.1 generates it
// in Python (english_stemmer.py), for rank/topic_support.py's word matching.
// A line-for-line port of the generated routines; the lab0/lab1/lab2 labels
// stand for the generated code's raised-and-caught labels. ASCII words only:
// topic_support leaves every other word as it is.

const G_V = new Set("aeiouy");
const G_V_WXY = new Set("Yaeiouwxy");
const G_VALID_LI = new Set("cdeghkmnrt");
const G_AEO = new Set("aeo");

// Among(s, substring_i, result)
const A_0 = [["arsen", -1, -1], ["commun", -1, -1], ["emerg", -1, -1], ["gener", -1, -1], ["inter", -1, -1],
  ["later", -1, -1], ["organ", -1, -1], ["past", -1, -1], ["univers", -1, -1]];
const A_1 = [["'", -1, 1], ["'s'", 0, 1], ["'s", -1, 1]];
const A_2 = [["ied", -1, 2], ["s", -1, 3], ["ies", 1, 2], ["sses", 1, 1], ["ss", 1, -1], ["us", 1, -1]];
const A_3 = [["succ", -1, 1], ["proc", -1, 1], ["exc", -1, 1]];
const A_4 = [["even", -1, 2], ["cann", -1, 2], ["inn", -1, 2], ["earr", -1, 2], ["herr", -1, 2], ["out", -1, 2],
  ["y", -1, 1]];
const A_5 = [["", -1, -1], ["ed", 0, 2], ["eed", 1, 1], ["ing", 0, 3], ["edly", 0, 2], ["eedly", 4, 1], ["ingly", 0, 2]];
const A_6 = [["", -1, 3], ["bb", 0, 2], ["dd", 0, 2], ["ff", 0, 2], ["gg", 0, 2], ["bl", 0, 1], ["mm", 0, 2],
  ["nn", 0, 2], ["pp", 0, 2], ["rr", 0, 2], ["at", 0, 1], ["tt", 0, 2], ["iz", 0, 1]];
const A_7 = [["anci", -1, 3], ["enci", -1, 2], ["ogi", -1, 14], ["li", -1, 16], ["bli", 3, 12], ["abli", 4, 4],
  ["alli", 3, 8], ["fulli", 3, 9], ["lessli", 3, 15], ["ousli", 3, 10], ["entli", 3, 5], ["aliti", -1, 8],
  ["biliti", -1, 12], ["iviti", -1, 11], ["tional", -1, 1], ["ational", 14, 7], ["alism", -1, 8], ["ation", -1, 7],
  ["ization", 17, 6], ["izer", -1, 6], ["ator", -1, 7], ["iveness", -1, 11], ["fulness", -1, 9],
  ["ousness", -1, 10], ["ogist", -1, 13]];
const A_7_TO = { 1: "tion", 2: "ence", 3: "ance", 4: "able", 5: "ent", 6: "ize", 7: "ate", 8: "al", 9: "ful",
  10: "ous", 11: "ive", 12: "ble", 13: "og", 15: "less" };
const A_8 = [["icate", -1, 4], ["ative", -1, 6], ["alize", -1, 3], ["iciti", -1, 4], ["ical", -1, 4],
  ["tional", -1, 1], ["ational", 5, 2], ["ful", -1, 5], ["ness", -1, 5]];
const A_8_TO = { 1: "tion", 2: "ate", 3: "al", 4: "ic" };
const A_9 = [["ic", -1, 1], ["ance", -1, 1], ["ence", -1, 1], ["able", -1, 1], ["ible", -1, 1], ["ate", -1, 1],
  ["ive", -1, 1], ["ize", -1, 1], ["iti", -1, 1], ["al", -1, 1], ["ism", -1, 1], ["ion", -1, 2], ["er", -1, 1],
  ["ous", -1, 1], ["ant", -1, 1], ["ent", -1, 1], ["ment", 15, 1], ["ement", 16, 1]];
const A_10 = [["e", -1, 1], ["l", -1, 2]];
const A_11 = [["andes", -1, -1], ["atlas", -1, -1], ["bias", -1, -1], ["cosmos", -1, -1], ["early", -1, 6],
  ["gently", -1, 4], ["howe", -1, -1], ["idly", -1, 3], ["news", -1, -1], ["only", -1, 7], ["singly", -1, 8],
  ["skies", -1, 2], ["skis", -1, 1], ["sky", -1, -1], ["ugly", -1, 5]];
const AS_11 = ["ski", "sky", "idl", "gentl", "ugli", "earli", "onli", "singl"];

class EnglishStemmer {
  stemWord(word) {
    this.current = word;
    this.cursor = 0;
    this.limit = word.length;
    this.limitBackward = 0;
    this.bra = 0;
    this.ket = this.limit;
    this.stem();
    return this.current;
  }

  // ---- basestemmer.py ----
  inGrouping(s) {
    if (this.cursor >= this.limit || !s.has(this.current[this.cursor])) return false;
    this.cursor += 1;
    return true;
  }
  goInGrouping(s) {
    while (this.cursor < this.limit) {
      if (!s.has(this.current[this.cursor])) return true;
      this.cursor += 1;
    }
    return false;
  }
  inGroupingB(s) {
    if (this.cursor <= this.limitBackward || !s.has(this.current[this.cursor - 1])) return false;
    this.cursor -= 1;
    return true;
  }
  goOutGrouping(s) {
    while (this.cursor < this.limit) {
      if (s.has(this.current[this.cursor])) return true;
      this.cursor += 1;
    }
    return false;
  }
  outGroupingB(s) {
    if (this.cursor <= this.limitBackward || s.has(this.current[this.cursor - 1])) return false;
    this.cursor -= 1;
    return true;
  }
  goOutGroupingB(s) {
    while (this.cursor > this.limitBackward) {
      if (s.has(this.current[this.cursor - 1])) return true;
      this.cursor -= 1;
    }
    return false;
  }
  eqSB(s) {
    if (this.cursor - s.length < this.limitBackward || this.current.slice(this.cursor - s.length, this.cursor) !== s) {
      return false;
    }
    this.cursor -= s.length;
    return true;
  }
  findAmong(v) {
    let i = 0, j = v.length, commonI = 0, commonJ = 0, firstKeyInspected = false;
    const c = this.cursor, l = this.limit;
    while (true) {
      const k = i + ((j - i) >> 1);
      let diff = 0, common = Math.min(commonI, commonJ);
      const w = v[k][0];
      for (let i2 = common; i2 < w.length; i2++) {
        if (c + common === l) { diff = -1; break; }
        diff = this.current.charCodeAt(c + common) - w.charCodeAt(i2);
        if (diff !== 0) break;
        common += 1;
      }
      if (diff < 0) { j = k; commonJ = common; } else { i = k; commonI = common; }
      if (j - i <= 1) {
        if (i > 0 || j === i || firstKeyInspected) break;
        firstKeyInspected = true;
      }
    }
    while (true) {
      const [s, substringI, result] = v[i];
      if (commonI >= s.length) { this.cursor = c + s.length; return result; }
      i = substringI;
      if (i < 0) return 0;
    }
  }
  findAmongB(v) {
    let i = 0, j = v.length, commonI = 0, commonJ = 0, firstKeyInspected = false;
    const c = this.cursor, lb = this.limitBackward;
    while (true) {
      const k = i + ((j - i) >> 1);
      let diff = 0, common = Math.min(commonI, commonJ);
      const w = v[k][0];
      for (let i2 = w.length - 1 - common; i2 >= 0; i2--) {
        if (c - common === lb) { diff = -1; break; }
        diff = this.current.charCodeAt(c - 1 - common) - w.charCodeAt(i2);
        if (diff !== 0) break;
        common += 1;
      }
      if (diff < 0) { j = k; commonJ = common; } else { i = k; commonI = common; }
      if (j - i <= 1) {
        if (i > 0 || j === i || firstKeyInspected) break;
        firstKeyInspected = true;
      }
    }
    while (true) {
      const [s, substringI, result] = v[i];
      if (commonI >= s.length) { this.cursor = c - s.length; return result; }
      i = substringI;
      if (i < 0) return 0;
    }
  }
  sliceFrom(s) {
    const adjustment = s.length - (this.ket - this.bra);
    this.current = this.current.slice(0, this.bra) + s + this.current.slice(this.ket);
    this.limit += adjustment;
    if (this.cursor >= this.ket) this.cursor += adjustment;
    else if (this.cursor > this.bra) this.cursor = this.bra;
    this.ket = this.bra + s.length;
  }
  sliceDel() { this.sliceFrom(""); }
  charBefore(ch) { return this.cursor > this.limitBackward && this.current[this.cursor - 1] === ch; }

  // ---- english_stemmer.py ----
  prelude() {
    this.yFound = false;
    const v1 = this.cursor;
    lab0: {
      this.bra = this.cursor;
      if (this.cursor === this.limit || this.current[this.cursor] !== "'") break lab0;
      this.cursor += 1;
      this.ket = this.cursor;
      this.sliceDel();
    }
    this.cursor = v1;
    const v2 = this.cursor;
    lab0: {
      this.bra = this.cursor;
      if (this.cursor === this.limit || this.current[this.cursor] !== "y") break lab0;
      this.cursor += 1;
      this.ket = this.cursor;
      this.sliceFrom("Y");
      this.yFound = true;
    }
    this.cursor = v2;
    const v3 = this.cursor;
    while (true) {
      const v4 = this.cursor;
      let found = false;
      while (true) {
        const v5 = this.cursor;
        lab2: {
          if (!this.inGrouping(G_V)) break lab2;
          this.bra = this.cursor;
          if (this.cursor === this.limit || this.current[this.cursor] !== "y") break lab2;
          this.cursor += 1;
          this.ket = this.cursor;
          this.cursor = v5;
          found = true;
        }
        if (found) break;
        this.cursor = v5;
        if (this.cursor >= this.limit) break;
        this.cursor += 1;
      }
      if (!found) { this.cursor = v4; break; }
      this.sliceFrom("Y");
      this.yFound = true;
    }
    this.cursor = v3;
  }

  markRegions() {
    this.p1 = this.limit;
    this.p2 = this.limit;
    const v1 = this.cursor;
    lab0: {
      const v2 = this.cursor;
      if (this.findAmong(A_0) === 0) {
        this.cursor = v2;
        if (!this.goOutGrouping(G_V)) break lab0;
        this.cursor += 1;
        if (!this.goInGrouping(G_V)) break lab0;
        this.cursor += 1;
      }
      this.p1 = this.cursor;
      if (!this.goOutGrouping(G_V)) break lab0;
      this.cursor += 1;
      if (!this.goInGrouping(G_V)) break lab0;
      this.cursor += 1;
      this.p2 = this.cursor;
    }
    this.cursor = v1;
  }

  shortv() {
    const v1 = this.limit - this.cursor;
    if (this.outGroupingB(G_V_WXY) && this.inGroupingB(G_V) && this.outGroupingB(G_V)) return true;
    this.cursor = this.limit - v1;
    if (this.outGroupingB(G_V) && this.inGroupingB(G_V) && !(this.cursor > this.limitBackward)) return true;
    this.cursor = this.limit - v1;
    return this.eqSB("past");
  }

  r1() { return this.p1 <= this.cursor; }
  r2() { return this.p2 <= this.cursor; }

  step1a() {
    const v1 = this.limit - this.cursor;
    this.ket = this.cursor;
    if (this.findAmongB(A_1) === 0) this.cursor = this.limit - v1;
    else { this.bra = this.cursor; this.sliceDel(); }
    this.ket = this.cursor;
    const among = this.findAmongB(A_2);
    if (among === 0) return false;
    this.bra = this.cursor;
    if (among === 1) this.sliceFrom("ss");
    else if (among === 2) {
      const v2 = this.limit - this.cursor;
      if (!(this.cursor - 2 < this.limitBackward)) {
        this.cursor -= 2;
        this.sliceFrom("i");
      } else {
        this.cursor = this.limit - v2;
        this.sliceFrom("ie");
      }
    } else if (among === 3) {
      if (this.cursor <= this.limitBackward) return false;
      this.cursor -= 1;
      if (!this.goOutGroupingB(G_V)) return false;
      this.cursor -= 1;
      this.sliceDel();
    }
    return true;
  }

  step1b() {
    this.ket = this.cursor;
    let among = this.findAmongB(A_5);
    this.bra = this.cursor;
    const v1 = this.limit - this.cursor;
    lab0: {
      if (among === 1) {
        const v2 = this.limit - this.cursor;
        if (this.r1()) {
          const v3 = this.limit - this.cursor;
          if (!(this.findAmongB(A_3) !== 0 && !(this.cursor > this.limitBackward))) {
            this.cursor = this.limit - v3;
            this.sliceFrom("ee");
          }
        }
        this.cursor = this.limit - v2;
      } else if (among === 2) {
        break lab0;
      } else if (among === 3) {
        among = this.findAmongB(A_4);
        if (among === 0) break lab0;
        if (among === 1) {
          const v4 = this.limit - this.cursor;
          if (!this.outGroupingB(G_V)) break lab0;
          if (this.cursor > this.limitBackward) break lab0;
          this.cursor = this.limit - v4;
          this.bra = this.cursor;
          this.sliceFrom("ie");
        } else if (this.cursor > this.limitBackward) break lab0;
      }
      return true;
    }
    this.cursor = this.limit - v1;
    const v5 = this.limit - this.cursor;
    if (!this.goOutGroupingB(G_V)) return false;
    this.cursor -= 1;
    this.cursor = this.limit - v5;
    this.sliceDel();
    this.ket = this.cursor;
    this.bra = this.cursor;
    const v6 = this.limit - this.cursor;
    among = this.findAmongB(A_6);
    if (among === 1) {
      this.sliceFrom("e");
      return false;
    } else if (among === 2) {
      const v7 = this.limit - this.cursor;
      if (this.inGroupingB(G_AEO) && !(this.cursor > this.limitBackward)) return false;
      this.cursor = this.limit - v7;
    } else {
      if (this.cursor !== this.p1) return false;
      const v8 = this.limit - this.cursor;
      if (!this.shortv()) return false;
      this.cursor = this.limit - v8;
      this.sliceFrom("e");
      return false;
    }
    this.cursor = this.limit - v6;
    this.ket = this.cursor;
    if (this.cursor <= this.limitBackward) return false;
    this.cursor -= 1;
    this.bra = this.cursor;
    this.sliceDel();
    return true;
  }

  step1c() {
    this.ket = this.cursor;
    if (this.charBefore("y") || this.charBefore("Y")) this.cursor -= 1;
    else return false;
    this.bra = this.cursor;
    if (!this.outGroupingB(G_V)) return false;
    if (this.cursor <= this.limitBackward) return false;
    this.sliceFrom("i");
    return true;
  }

  step2() {
    this.ket = this.cursor;
    const among = this.findAmongB(A_7);
    if (among === 0) return false;
    this.bra = this.cursor;
    if (!this.r1()) return false;
    if (A_7_TO[among] !== undefined) this.sliceFrom(A_7_TO[among]);
    else if (among === 14) {
      if (!this.charBefore("l")) return false;
      this.cursor -= 1;
      this.sliceFrom("og");
    } else {
      if (!this.inGroupingB(G_VALID_LI)) return false;
      this.sliceDel();
    }
    return true;
  }

  step3() {
    this.ket = this.cursor;
    const among = this.findAmongB(A_8);
    if (among === 0) return false;
    this.bra = this.cursor;
    if (!this.r1()) return false;
    if (A_8_TO[among] !== undefined) this.sliceFrom(A_8_TO[among]);
    else if (among === 5) this.sliceDel();
    else {
      if (!this.r2()) return false;
      this.sliceDel();
    }
    return true;
  }

  step4() {
    this.ket = this.cursor;
    const among = this.findAmongB(A_9);
    if (among === 0) return false;
    this.bra = this.cursor;
    if (!this.r2()) return false;
    if (among === 1) this.sliceDel();
    else {
      if (this.charBefore("s") || this.charBefore("t")) this.cursor -= 1;
      else return false;
      this.sliceDel();
    }
    return true;
  }

  step5() {
    this.ket = this.cursor;
    const among = this.findAmongB(A_10);
    if (among === 0) return false;
    this.bra = this.cursor;
    if (among === 1) {
      if (!this.r2()) {
        if (!this.r1()) return false;
        const v1 = this.limit - this.cursor;
        if (this.shortv()) return false;
        this.cursor = this.limit - v1;
      }
      this.sliceDel();
    } else {
      if (!this.r2()) return false;
      if (!this.charBefore("l")) return false;
      this.cursor -= 1;
      this.sliceDel();
    }
    return true;
  }

  exception1() {
    this.bra = this.cursor;
    const among = this.findAmong(A_11);
    if (among === 0) return false;
    this.ket = this.cursor;
    if (this.cursor < this.limit) return false;
    if (among > 0) this.sliceFrom(AS_11[among - 1]);
    return true;
  }

  postlude() {
    if (!this.yFound) return;
    this.current = this.current.replaceAll("Y", "y");
  }

  stem() {
    const v1 = this.cursor;
    if (this.exception1()) return;
    this.cursor = v1;
    if (this.cursor + 3 > this.limit) return;
    this.cursor = v1;
    this.prelude();
    this.markRegions();
    this.limitBackward = this.cursor;
    this.cursor = this.limit;
    for (const step of [this.step1a, this.step1b, this.step1c, this.step2, this.step3, this.step4, this.step5]) {
      const v = this.limit - this.cursor;
      step.call(this);
      this.cursor = this.limit - v;
    }
    this.cursor = this.limitBackward;
    this.postlude();
  }
}

const stemmer = new EnglishStemmer();
const cache = new Map();

// topic_support._stem: a non-ASCII word stays as it is.
export function stem(word) {
  if (!/^[\x00-\x7f]*$/.test(word)) return word;
  let out = cache.get(word);
  if (out === undefined) {
    out = stemmer.stemWord(word);
    if (cache.size > 16384) cache.clear();
    cache.set(word, out);
  }
  return out;
}
