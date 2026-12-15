// Pip's tea break: the day's deck of lab jokes and tiny facts, shown one at a
// time. A port of tea_break.py and tea_live.py; reader/fixtures/tea-golden.json
// (tests/test_reader_tea.py) holds the app's own output for fictional inputs.
//
// API for the page (real-services wraps it as services.teaNotes(digestId)):
//   await teaDeck({ digestId, store, feedItems, profile, now, refresh, record })
//     -> string[] (15 cards; the first is the daily note, as web.py's daily_notes)
//   Reading pages pass record: true (the default); Settings/Saved preview with
//   record: false. The brew passes refresh: true once it has saved the digest
//   (pipeline.run_all does daily_tea_deck(..., refresh=True)).
//   `observations: {brew, corpus}` may replace what teaDeck computes itself.
// Never throws: any failure falls back to the date-derived deck.
//
// What the store keeps (store.mjs): kv "teaDecks" = {day: [cards]} (tea_deck_days),
// the last 400 days, in backups, imported from the old site and brought over.
// Brew cards read the digest's saved funnel and "not shown" list (recordDigest).

const DAY = 86400000;
export const DAILY_TEA_DECK_SIZE = 15;
export const DAILY_JOKES = 10;
export const DAILY_FACTS = 5;
export const BREW_CARDS = 2;
export const CORPUS_CARDS = 2;
export const GENERATED_JOKES = 2;
export const BREW_PREFIX = "From your brew — ";
export const FEED_PREFIX = "From the feed — ";
export const JOKE_PREFIX = "Lab joke — ";

// The curated banks, as tea_break.py has them.
const TEA_FACTS = Object.freeze([
  "Tiny fact — The ribosome’s catalytic center is RNA, so every protein begins with an RNA-powered reaction.",
  "Tiny fact — Most of DNA’s stability comes from bases stacking like coins, not from the hydrogen bonds that get all the credit.",
  "Tiny fact — Cytoplasm carries 300–400 grams of macromolecule per litre; a protein inside a cell lives in a crowd, not a solution.",
  "Tiny fact — A hydrogen bond in liquid water lasts about a picosecond before it swaps partners.",
  "Tiny fact — A swimming bacterium lives near Reynolds number 10⁻⁵: stop pushing and it coasts less than an atom’s width.",
  "Tiny fact — Diffusion is superb at short range and hopeless at long range — a protein crosses a bacterium in about a tenth of a second and would need centuries to cross a metre.",
  "Tiny fact — Titin, the largest human protein, runs to roughly 34,000 amino acids: one gene, one enormous molecular spring.",
  "Tiny fact — ATP synthase is a rotary motor. Its stalk turns inside the membrane, and one full revolution releases three ATP.",
  "Tiny fact — Kinesin walks a microtubule in 8-nanometre steps, one head passing the other.",
  "Tiny fact — Cryo-EM vitrifies water rather than freezing it: cool fast enough and it becomes glass, so no ice crystals shred the sample.",
  "Tiny fact — Single-particle cryo-EM combines images of many frozen particles in different orientations into one three-dimensional reconstruction.",
  "Tiny fact — The genetic code is degenerate along chemical lines: synonymous codons cluster so many single-base slips keep the amino acid’s character.",
  "Tiny fact — An E. coli replisome copies DNA at roughly a thousand base pairs a second and still errs less than once per billion bases.",
  "Tiny fact — Optical tweezers hold a bead in a beam of light, and the trap behaves like a spring soft enough to weigh a single motor protein.",
  "Tiny fact — At the nanoscale, Brownian motion helps self-assembling particles explore possible arrangements.",
  "Tiny fact — DNA origami usually folds one long scaffold with hundreds of short staple strands.",
  "Tiny fact — A piconewton is a trillionth of a newton, yet it is a practical unit for measuring molecular forces.",
  "Tiny fact — The same four DNA bases can encode both genes and programmable nanoscale geometry.",
  "Tiny fact — A colloid can look uniform to the eye while containing millions of particles large enough to scatter light.",
  "Tiny fact — An alpha helix makes one complete turn about every 3.6 amino-acid residues.",
  "Tiny fact — Double-stranded DNA has a persistence length of roughly 50 nanometres under typical physiological conditions.",
  "Tiny fact — Fluorescence lifetimes are measured in nanoseconds, and they report on a molecule’s surroundings rather than on how bright it looks.",
  "Tiny fact — A protein structure is a useful pose, not a frozen biography; proteins keep moving as they work.",
  "Tiny fact — An atomic-force microscope maps a surface by feeling it with a tiny cantilever instead of illuminating it.",
  "Tiny fact — A DNA origami staple set arrives as ordinary oligos in a plastic plate, so an object with nanometre features comes by post.",
  "Tiny fact — Magnesium screens the phosphate backbone's charge; without it a folded origami simply pushes itself apart.",
  "Tiny fact — Blunt-end stacking, not base pairing, is what makes separate origami tiles polymerise without forming a single new bond.",
  "Tiny fact — Strand displacement needs no enzyme: a toehold of six or seven bases lets one strand pry another off.",
  "Tiny fact — DNA computing has solved Hamiltonian path problems in a test tube, using hybridisation itself as the search.",
  "Tiny fact — The nuclear pore passes small molecules freely and gates large ones with no moving door — the barrier is a mesh of disordered protein.",
  "Tiny fact — Intrinsically disordered regions make up roughly a third of the human proteome and were long dismissed as unfoldable junk.",
  "Tiny fact — Liquid-liquid phase separation builds a compartment with no membrane at all, held together only by weak multivalent contacts.",
  "Tiny fact — AlphaFold's pLDDT confidence tracks disorder: a low score often means the region genuinely has no fixed structure.",
  "Tiny fact — Protein design became tractable when the field stopped predicting structure from sequence and started choosing a structure to search a sequence for.",
  "Tiny fact — A designed protein can out-stabilise almost anything natural, because evolution never optimised for boiling.",
  "Tiny fact — Directed evolution won a Nobel Prize for deliberately doing what nature does slowly: mutate, select, repeat.",
  "Tiny fact — A ribozyme can be evolved in vitro in weeks, compressing a search that took biology millions of years.",
  "Tiny fact — Lipid nanoparticles deliver mRNA by escaping the endosome, and that escape step is still only a few percent efficient.",
  "Tiny fact — Ionisable lipids are neutral in blood and charged in the endosome — a pH switch that made mRNA vaccines practical.",
  "Tiny fact — Codon choice changes how fast a ribosome moves and therefore how a protein folds, so a synonymous change is not always silent.",
  "Tiny fact — A typical human protein has a half-life of hours to days: the proteome is rebuilt constantly, not maintained.",
  "Tiny fact — Molecular dynamics simulations still spend most of their compute on water.",
  "Tiny fact — A microsecond of all-atom simulation was a landmark result in 2000 and is now an afternoon.",
  "Tiny fact — Force fields are fitted rather than derived, so a simulation is an interpolation wearing the clothes of physics.",
  "Tiny fact — Single-molecule FRET reports distances from two to ten nanometres, a window that happens to match most protein conformational changes.",
  "Tiny fact — Super-resolution microscopy beats the diffraction limit by never imaging two nearby molecules in the same instant.",
  "Tiny fact — Expansion microscopy gains resolution by physically swelling the sample in a hydrogel instead of improving the optics.",
  "Tiny fact — A DNA synthesiser writes about two hundred bases reliably; everything longer is assembled from those pieces.",
  "Tiny fact — Nanopore sequencing reads a strand by measuring the ionic current it blocks, making the signal electrical rather than optical.",
  "Tiny fact — The cost of reading a genome fell faster than Moore's law for a decade, which is why the bottleneck moved to interpretation.",
]);
const TEA_JOKES = Object.freeze([
  "Lab joke — Reviewer 2 requested one small experiment. It has now developed its own grant proposal.",
  "Lab joke — Reviewer 1 loved it. Reviewer 3 loved it. Reviewer 2 is why we are all here today.",
  "Lab joke — The null hypothesis was not rejected; it has asked to remain anonymous.",
  "Lab joke — The p-value came in at 0.051, so we called it a trend and walked past it briskly.",
  "Lab joke — Good news: the result is fully reproducible. Bad news: so is the artifact.",
  "Lab joke — The pilot experiment worked on the very first try, which is how we knew something was wrong.",
  "Lab joke — The error bars are small because we only kept the runs where they were.",
  "Lab joke — My data shows a beautiful trend. It also has three points, two of which are the same point.",
  "Lab joke — The instrument is perfectly fine. It only makes that noise while being observed.",
  "Lab joke — The cluster job ran for six days and returned a single number. The number was “nan”.",
  "Lab joke — I automated the analysis to save time, and I have been maintaining the script ever since.",
  "Lab joke — The freezer inventory says the sample is in box 7. Box 7 disagrees, and box 7 has seniority.",
  "Lab joke — The buffer is fresh, in the sense that somebody made it once, at some point.",
  "Lab joke — We named the mutant after what it does. It has since stopped doing that.",
  "Lab joke — I finally read the supplementary information. The paper was in there.",
  "Lab joke — Nothing sharpens a literature review like finding the study you planned to run, published in 2011.",
  "Lab joke — The microscope found a perfect field of view. It was on the neighbouring slide.",
  "Lab joke — My control experiment worked beautifully. Unfortunately it controlled the hypothesis out of existence.",
  "Lab joke — The gel had excellent bands. The interpretation immediately went off-lane.",
  "Lab joke — The assay was robust right up until somebody else tried it.",
  "Lab joke — The methods section said “briefly.” The lab remembers it differently.",
  "Lab joke — The protocol said mix gently. The vortex mixer took that personally.",
  "Lab joke — The sample was at room temperature. The room declined to specify which temperature.",
  "Lab joke — My notebook and I agree on everything except what I wrote yesterday.",
  "Lab joke — The deadline improved my writing enormously: it removed every paragraph I could not defend.",
  "Lab joke — I was told to keep the talk high level. I have now explained the whole field on one slide and nothing on the other forty.",
  "Lab joke — Every simulation converges eventually. Mine is exploring the alternatives first.",
  "Lab joke — The benchmark was state of the art until the test set met the training set.",
  "Lab joke — I asked the model for its confidence. It gave six decimal places and changed the subject.",
  "Lab joke — I told the model to be concise. It wrote a paragraph explaining that it would be concise.",
  "Lab joke — In silico experiments never spill, but they can still leak data.",
  "Lab joke — The colloid insisted it was stable. Gravity asked for a longer time course.",
  "Lab joke — DNA origami is molecular flat-pack furniture, except the staples really are included.",
  "Lab joke — The grant was funded, then the budget was cut by forty percent, so we will do all of the aims at half the speed and call it focus.",
  "Lab joke — My no-cost extension has now outlived two lab members and one instrument.",
  "Lab joke — The PI said we should write this up. That was the entire experimental design.",
  "Lab joke — Our collaboration has a shared drive, a shared vision, and no shared file-naming convention.",
  "Lab joke — Someone found a bug in the analysis. The bug turned out to be load-bearing.",
  "Lab joke — We pre-registered the hypothesis. The data pre-registered its objection.",
  "Lab joke — My figure has seven panels because the story has one point and six caveats.",
  "Lab joke — Panel A took two years. Panel B took two hours and is the one everyone cites.",
  "Lab joke — The reviewer asked for a mechanism. We had a correlation and a diagram with arrows.",
  "Lab joke — Every arrow in a schematic conceals at least one entire PhD.",
  "Lab joke — Rejected without review, which is the fastest feedback this project has ever received.",
  "Lab joke — Desk rejection: all the speed of peer review with none of the peer.",
  "Lab joke — The preprint has four thousand downloads and one comment, which is a typo correction.",
  "Lab joke — We posted the preprint at two in the morning so nobody would read the acknowledgements.",
  "Lab joke — The journal's impact factor is twelve. The paper's impact is my mother reading the abstract.",
  "Lab joke — The first citation arrived today. It was us.",
  "Lab joke — The h-index mostly measures how long you have been alive.",
  "Lab joke — I gave a talk to forty people. Two were awake and one was the next speaker.",
  "Lab joke — Question time opened with more of a comment than a question, and the room quietly aged.",
  "Lab joke — The poster session had free wine, which remains the only known treatment for a poster session.",
  "Lab joke — My poster was in the far corner by the fire exit, which at least made leaving convenient.",
  "Lab joke — The conference Wi-Fi held up beautifully right until the first live demo.",
  "Lab joke — The demo worked in the hotel room. The hotel room is now a co-author.",
  "Lab joke — The keynote showed data from 1998 and it was still better than mine.",
  "Lab joke — My talk was scheduled immediately after lunch, the hour when science goes to die.",
  "Lab joke — I networked at the conference, meaning I stood near the coffee and made eye contact with the sugar.",
  "Lab joke — The cells look happy. The cells have never looked happy; I have simply lowered my standards.",
  "Lab joke — Passage forty-seven has developed a personality and I no longer trust it.",
  "Lab joke — Contamination is nature's way of asking whether you really needed that experiment.",
  "Lab joke — The incubator held 37 degrees, give or take one student leaving the door open.",
  "Lab joke — The animal work was approved, budgeted and scheduled. The animals were not consulted.",
  "Lab joke — The knockout has no phenotype, which we will be describing as surprisingly robust compensation.",
  "Lab joke — We cloned it in a week and sequenced it in a week, and it was wrong in both weeks.",
  "Lab joke — The plasmid map and the plasmid have agreed to differ.",
  "Lab joke — The assembly worked on the first attempt, so I have not slept, waiting for the catch.",
  "Lab joke — One clean band, which guarantees it will fail tomorrow for reasons nobody will establish.",
  "Lab joke — The negative control has a band. We are all going home.",
  "Lab joke — The column ran beautifully and eluted absolutely nothing.",
  "Lab joke — The protein expressed magnificently, entirely into inclusion bodies.",
  "Lab joke — My protein is soluble at every concentration too low to be useful.",
  "Lab joke — The crystal diffracted to six angstroms, enough to confirm we have a protein and nothing else.",
  "Lab joke — The spectrum is beautifully clean if you ignore the region containing the answer.",
  "Lab joke — The mass spec found keratin. The mass spec always finds keratin.",
  "Lab joke — The plate reader returns ninety-six wells of hope and one gradient of evaporation.",
  "Lab joke — Row H is always strange. Nobody knows why. Row H knows why.",
  "Lab joke — The autoclave is running, so the whole floor now smells like a decision.",
  "Lab joke — Somebody has taken the good pipette. There is a list, and there will be a reckoning.",
  "Lab joke — The minus-eighty alarm went off at three in the morning, as it always has and always will.",
  "Lab joke — The dewar is full of everything except a record of what is in it.",
  "Lab joke — I ordered the reagent in March. It arrives in November. The project ended in July.",
  "Lab joke — The quote was in euros, the budget in dollars, and the finance office in another dimension.",
  "Lab joke — Purchasing rejected the order because the vendor's name contained an ampersand.",
  "Lab joke — The code runs. The code has always run. What the code does is a separate research question.",
  "Lab joke — The results reproduce on my machine, which is now formally a piece of scientific equipment.",
  "Lab joke — I containerised the pipeline so that it can now fail identically everywhere.",
  "Lab joke — Version control tells me the truth about what I did, which is why I sometimes avoid it.",
  "Lab joke — The commit message says fix. It changed four hundred lines and the conclusion.",
  "Lab joke — The random seed was 42 and, for one glorious afternoon, so was the result.",
  "Lab joke — We tuned the hyperparameters until the model agreed with us. This is called domain knowledge.",
  "Lab joke — The ablation removed the component and performance improved, so there will be no ablation section.",
  "Lab joke — The model is interpretable in the sense that we have a heatmap and a confident tone.",
  "Lab joke — The benchmark saturated, so the field built a harder benchmark and saturated that too.",
  "Lab joke — The model drafted the related work and cited three papers that would have been excellent.",
  "Lab joke — I asked it to check my algebra. It agreed with me warmly, and incorrectly.",
  "Lab joke — Our uncertainty estimates are well calibrated on the data where we measured the calibration.",
  "Lab joke — The dataset is public, the labels are proprietary, and the ground truth is in somebody's notebook.",
  "Lab joke — It self-assembled overnight while nobody watched, which remains our most reliable protocol.",
  "Lab joke — It folds perfectly at two hundred millimolar magnesium, a condition found nowhere in biology.",
  "Lab joke — The micrograph shows exactly what we designed, in the four fields of view we are showing you.",
  "Lab joke — The shift assay says it bound something. The something remains at large.",
  "Lab joke — The yield is eighty percent if you define yield generously and eight percent if you do not.",
  "Lab joke — Twenty-four hours to anneal, three minutes to ruin it at the bench.",
  "Lab joke — Our construct is stable in buffer, stable in serum, and extremely stable in the introduction.",
  "Lab joke — The instrument was serviced last week, so it is now broken in an entirely new way.",
  "Lab joke — I wrote the discussion first, which is how I discovered what the paper was about.",
  "Lab joke — The limitations paragraph is where I keep the experiments I could not afford.",
  "Lab joke — Statistics is the art of being uncertain with confidence intervals.",
  "Lab joke — We powered the study for the effect we wanted rather than the effect that exists.",
  "Lab joke — The outlier was removed for technical reasons, the technical reason being that it was inconvenient.",
]);
export { TEA_FACTS, TEA_JOKES };
export const TEA_NOTE_BANK = Object.freeze([...TEA_FACTS, ...TEA_JOKES]);

// tea_live.py's grammar.
const SLOTS = {
  "instrument": [
    "the mass spec",
    "the plate reader",
    "the confocal",
    "the centrifuge",
    "the HPLC",
    "the NMR",
    "the flow cytometer",
    "the thermocycler",
    "the sonicator",
    "the freeze dryer",
    "the microscope",
    "the autoclave"
  ],
  "reagent": [
    "the buffer",
    "the antibody",
    "the enzyme stock",
    "the primer set",
    "the master mix",
    "the competent cells",
    "the crosslinker",
    "the gel stain"
  ],
  "artefact": [
    "the manuscript",
    "the rebuttal",
    "the grant",
    "the poster",
    "the slide deck",
    "the protocol",
    "the thesis chapter",
    "the figure legend"
  ],
  "code": [
    "the analysis script",
    "the pipeline",
    "the notebook",
    "the config file",
    "the container image",
    "the plotting code"
  ],
  "occasion": [
    "overnight",
    "on a Friday",
    "during the site visit",
    "mid-demo",
    "two days before the deadline",
    "while nobody was watching",
    "the week it was finally cited"
  ]
};
const SLOT_PERSPECTIVES = {
  "instrument": [
    "Instrument's view",
    "Facility manager's view",
    "Core technician's view",
    "Service engineer's view",
    "Booking calendar's view",
    "Night-shift researcher's view",
    "Maintenance log's view"
  ],
  "reagent": [
    "Reagent's view",
    "Bench scientist's view",
    "Lab manager's view",
    "Purchasing office's view",
    "Freezer's view"
  ],
  "artefact": [
    "PI's view",
    "Reviewer's view",
    "Editor's view",
    "Co-author's view",
    "Grant panel's view"
  ],
  "code": [
    "Dataset's view",
    "Analyst's view",
    "Computer's view",
    "Future maintainer's view",
    "Repository's view",
    "Model's view"
  ]
};
const TEMPLATES = [
  ["instrument", "{x} is working perfectly. It has simply chosen not to demonstrate that today."],
  ["instrument", "{x} broke {occasion}, as is traditional."],
  ["instrument", "Nobody has touched {x} since it started making that noise, and nobody intends to."],
  ["instrument", "The booking sheet says {x} is free. The booking sheet is an optimist."],
  ["instrument", "{x} was serviced last week and is now broken in an entirely new way."],
  ["instrument", "{x} produces beautiful data on samples we do not have."],
  ["instrument", "Someone has recalibrated {x} and left no note, which is its own kind of message."],
  ["reagent", "{x} is fresh, in the sense that somebody made it once."],
  ["reagent", "{x} has been relabelled twice and trusted once."],
  ["reagent", "{x} works perfectly in the hands of exactly one person, who has left."],
  ["reagent", "We are out of {x}, and the order was placed with great optimism in March."],
  ["reagent", "{x} expired last month, which we will be treating as a suggestion."],
  ["artefact", "{x} is nearly finished, and has been nearly finished for five weeks."],
  ["artefact", "{x} was due yesterday, which is why it now has an appendix."],
  ["artefact", "I have read {x} so many times that I can no longer tell whether it is English."],
  ["artefact", "Everyone has approved {x} except the person who has not read it."],
  ["artefact", "{x} improved enormously once I deleted the paragraph I could not defend."],
  ["code", "{x} runs. What {x} does is a separate research question."],
  ["code", "I fixed {x} and broke {x} in the same commit."],
  ["code", "{x} has one comment, and it says TODO."],
  ["code", "{x} works on my machine, which is now formally a piece of scientific equipment."],
  ["code", "{x} was written to be temporary and is now three years into its tenure."],
  ["code", "Nobody understands {x}, including the version of me that wrote it."],
];

// ---- Python compatibility --------------------------------------------------------------

const K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
const UTF8 = new TextEncoder();

// SHA-256 of a string's UTF-8 bytes, as lowercase hex. Synchronous on purpose:
// the decks sort by it many times over, and hex order is the digest's byte order.
export function sha256Hex(text) {
  const data = UTF8.encode(String(text));
  const length = data.length;
  const blocks = Math.ceil((length + 9) / 64);
  const bytes = new Uint8Array(blocks * 64);
  bytes.set(data);
  bytes[length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, Math.floor(length / 0x20000000));
  view.setUint32(bytes.length - 4, (length * 8) >>> 0);
  const h = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let b = 0; b < blocks; b += 1) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(b * 64 + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b2, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b2) ^ (a & c) ^ (b2 & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b2; b2 = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b2; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

// sorted(values, key=...) for keys that are strings or arrays of strings
// (Python compares str by code point; these keys are ASCII or ISO dates).
function sortedBy(values, key) {
  const keyed = values.map((value, index) => ({ value, index, k: [].concat(key(value)) }));
  keyed.sort((a, b) => {
    for (let i = 0; i < a.k.length; i += 1) if (a.k[i] !== b.k[i]) return a.k[i] < b.k[i] ? -1 : 1;
    return a.index - b.index;
  });
  return keyed.map((x) => x.value);
}

// format(x, f".{digits}f"): rounds the exact binary value, ties to even.
export function pyFixed(x, digits = 0) {
  const negative = x < 0 || Object.is(x, -0);
  const [whole, frac] = Math.abs(x).toFixed(100).split(".");
  const kept = frac.slice(0, digits), rest = frac.slice(digits);
  let up = rest[0] > "5" || (rest[0] === "5" && /[1-9]/.test(rest.slice(1)));
  if (rest[0] === "5" && !/[1-9]/.test(rest.slice(1))) up = Number((whole + kept).slice(-1)) % 2 === 1;
  let all = whole + kept;
  if (up) all = (BigInt(all) + 1n).toString().padStart(all.length, "0");
  const head = all.slice(0, all.length - digits) || "0";
  return (negative ? "-" : "") + (digits ? `${head}.${all.slice(all.length - digits)}` : head);
}
const pyRound = (x) => Number(pyFixed(x, 0));
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const plural = (n, singular, many = null) => (n === 1 ? singular : many || `${singular}s`);
const int = (value) => Math.trunc(Number(value) || 0);
const PY_SPACE = /[\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;
const pySplit = (text) => String(text).split(PY_SPACE).filter(Boolean);
const codePoints = (text) => [...String(text)].length;
// str.casefold for the scripts topic labels use (text.mjs carries the full table).
const casefold = (text) => String(text).toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ");

const isoOrdinal = (day) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) throw new Error(`Not a calendar day: ${day}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY + 719163; // date.toordinal()
};
// A datetime the app stored without a zone is UTC.
function utcTime(value) {
  if (value == null || value === "") return null;
  const text = String(value).trim();
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text) || !/T|\s\d/.test(text) ? text : `${text}Z`;
  const time = Date.parse(zoned.replace(" ", "T"));
  return Number.isFinite(time) ? time : null;
}

// ---- tea_break.py ------------------------------------------------------------------------

export function dailyPick(entries, count, day, kind) {
  const ordered = sortedBy(entries, (note) => sha256Hex(`${kind}|v1|${note}`));
  const start = (isoOrdinal(day) * count) % ordered.length;
  return Array.from({ length: count }, (_, offset) => ordered[(start + offset) % ordered.length]);
}

export function shuffle(notes, day, salt) {
  return sortedBy(notes, (note) => sha256Hex(`${salt}|${day}|${note}`));
}

export function leastRecentlyShown(entries, count, lastShown, kind) {
  return sortedBy(entries, (note) => [Object.hasOwn(lastShown, note) ? String(lastShown[note]) : "",
    sha256Hex(`${kind}|v1|${note}`)]).slice(0, Math.max(0, count));
}

export function composeDeck(jokes, facts, day) {
  const interleaved = [];
  facts.forEach((fact, index) => interleaved.push(...jokes.slice(index * 2, index * 2 + 2), fact));
  if (!interleaved.length) return [];
  const offset = parseInt(sha256Hex(`order|${day}`).slice(0, 2), 16) % interleaved.length;
  return [...interleaved.slice(offset), ...interleaved.slice(0, offset)];
}

// The date-derived rotation the app falls back to when its store fails.
export function fallbackDeck(day) {
  return composeDeck(dailyPick(TEA_JOKES, DAILY_JOKES, day, "joke"), dailyPick(TEA_FACTS, DAILY_FACTS, day, "fact"), day);
}

// daily_tea_deck after it has read the store: keep the day's served deck when
// it already carries the latest brew's cards (or there is still no brew),
// otherwise compose a new one from the least recently shown cards. `fresh`
// says the deck is new and should be recorded.
export function composeTeaDeck({ day, served = null, lastShown = {}, brew = [], corpus = [], refresh = false }) {
  const brewCards = shuffle(brew, day, "brew-selection").slice(0, BREW_CARDS);
  const servedBrew = served?.length ? served.filter((card) => card.startsWith(BREW_PREFIX)) : [];
  const sameBrew = servedBrew.length === brewCards.length && new Set(servedBrew).size === new Set(brewCards).size
    && brewCards.every((card) => servedBrew.includes(card));
  if (!refresh && served?.length && sameBrew) return { deck: [...served], fresh: false };
  if (!refresh && served?.length && !brewCards.length) return { deck: [...served], fresh: false };
  const corpusCards = shuffle(corpus, day, "corpus-selection").slice(0, CORPUS_CARDS);
  const generated = generatedJokes(GENERATED_JOKES, day, new Set(Object.keys(lastShown)));
  const jokes = shuffle([...leastRecentlyShown(TEA_JOKES, DAILY_JOKES - generated.length, lastShown, "joke"), ...generated],
    day, "joke-order");
  const facts = [...brewCards, ...corpusCards];
  facts.push(...leastRecentlyShown(TEA_FACTS, DAILY_FACTS - facts.length, lastShown, "fact"));
  const deck = composeDeck(jokes, shuffle(facts, day, "fact-order"), day);
  return deck.length ? { deck, fresh: true } : { deck: fallbackDeck(day), fresh: false };
}

// The page's call. Reads and records the deck through the store.
export async function teaDeck({ digestId, store, feedItems = [], profile, now = Date.now(), refresh = false, record = true,
  observations = null, feedCoveredSince = null } = {}) {
  try {
    const served = await store.teaDeckForDay(digestId);
    const brew = observations?.brew ?? brewObservations(await store.teaBrewInputs(digestId), { now });
    const lastShown = await store.teaNoteLastShown();
    const corpus = observations?.corpus ?? corpusObservations({ items: feedItems, now, coveredSince: feedCoveredSince,
      topics: watchedTopics(profile !== undefined ? profile : await store.getProfile()) });
    const { deck, fresh } = composeTeaDeck({ day: digestId, served, lastShown, brew, corpus, refresh });
    if (fresh && record) await store.recordTeaDeck(digestId, deck);
    return deck;
  } catch {
    try { return fallbackDeck(digestId); } catch { return []; } // Pip must never break the page.
  }
}

// ---- tea_live.py: the brew that just ran ----------------------------------------------------

// input (store.teaBrewInputs): {funnel: the digest's candidate funnel or null,
// slate: how many picks it saved, research: [{source, published_at}] of its R
// picks in slate order, missed: [{source, score}] strong-journal papers not
// shown, voteTotal: current ratings}.
export function brewObservations(input, { now = Date.now() } = {}) {
  try { return brewObservationsUnsafe(input ?? {}, now); } catch { return []; }
}

function brewObservationsUnsafe({ funnel = null, slate = 0, research = [], missed = [], voteTotal = 0 }, now) {
  const out = [];
  if (!funnel && !slate) return out;
  const f = funnel || {};
  const sources = research.map((r) => String(r.source || ""));
  const published = research.map((r) => r.published_at).filter(Boolean).map(utcTime).filter((t) => t != null);
  const shown = research.length;
  const considered = int(f.recent_research_items || f.recent_items || 0);
  const window = int(f.window_days || 0);
  if (considered && shown) {
    out.push(`${BREW_PREFIX}Pip considered ${thousands(considered)} research papers from the last ${window} ${plural(window, "day")} `
      + `and kept ${shown}. That is about one in ${Math.max(1, pyRound(considered / shown))}.`);
  }
  const nearDups = Array.isArray(f.cross_day_near_dup_drops) ? f.cross_day_near_dup_drops : [];
  const nearDupCount = Math.max(0, int(f.after_cross_source_dedupe) - int(f.after_cross_day_near_dup)) || nearDups.length;
  if (nearDupCount) {
    const best = nearDups.reduce((m, d) => Math.max(m, Number(d?.max_similarity || 0)), 0);
    const detail = best > 0 ? ` The closest matched at ${pyFixed(best * 100, 0)}%.` : "";
    out.push(`${BREW_PREFIX}${nearDupCount} ${plural(nearDupCount, "item")} in the candidate pool turned out to be a near-copy `
      + `of something you have already seen.${detail}`);
  }
  const dropped = Array.isArray(f.quality_gate_drops) ? f.quality_gate_drops : [];
  const droppedCount = Math.max(0, int(f.after_cross_day_near_dup) - int(f.after_quality_gate)) || dropped.length;
  if (droppedCount) out.push(`${BREW_PREFIX}${droppedCount} items were shown the door before ranking even started.`);
  if (missed.length) {
    const top = missed.reduce((best, m) => (Number(m.score || 0) > Number(best.score || 0) ? m : best));
    out.push(`${BREW_PREFIX}The nearest miss was ${String(top.source || "a journal")}, scoring ${pyFixed(Number(top.score || 0), 3)} `
      + "and finishing just outside the cut.");
  }
  if (sources.length >= 2) {
    const counts = new Map();
    for (const s of sources) counts.set(s, (counts.get(s) || 0) + 1);
    out.push(`${BREW_PREFIX}Today's ${shown} papers came from ${counts.size} different ${plural(counts.size, "source")}.`);
    const [busiest, count] = [...counts].reduce((best, e) => (e[1] > best[1] ? e : best));
    if (count >= 2) out.push(`${BREW_PREFIX}${busiest} supplied ${count} of them.`);
  }
  if (published.length) {
    const age = Math.floor((now - Math.min(...published)) / DAY);
    if (age >= 1) out.push(`${BREW_PREFIX}The oldest paper on today's slate went online ${age} ${plural(age, "day")} ago.`);
  }
  if (voteTotal) out.push(`${BREW_PREFIX}You have graded ${thousands(voteTotal)} items so far. Pip is keeping score.`);
  return out;
}

// ---- tea_live.py: the window's literature -----------------------------------------------------

export const normalizeTopicText = (value) => pySplit(casefold(value).replace(/[^\p{L}\p{N}]+/gu, " ")).join(" ");

// _watched_topics: up to ten interests (canonical facets with their aliases,
// else keywords) as [label, phrases[]].
export function watchedTopics(profile) {
  try {
    const canonical = profile?.canonical_facets && typeof profile.canonical_facets === "object" ? profile.canonical_facets : {};
    const topics = [];
    if (Object.keys(canonical).length) {
      for (const [label, facet] of Object.entries(canonical).slice(0, 10)) {
        const phrases = [label, ...(Array.isArray(facet?.aliases) ? facet.aliases : [])];
        const normalized = [...new Set(phrases.map((p) => normalizeTopicText(String(p))).filter(Boolean))];
        if (normalized.length) topics.push([String(label), normalized]);
      }
      return topics;
    }
    for (const keyword of (Array.isArray(profile?.keywords) ? profile.keywords : []).slice(0, 10)) {
      const label = String(keyword).trim();
      const normalized = normalizeTopicText(label);
      if (normalized) topics.push([label, [normalized]]);
    }
    return topics;
  } catch { return []; }
}

function topicCounts(titles, topics) {
  const normalized = titles.map((t) => ` ${normalizeTopicText(t)} `);
  const counts = new Map();
  for (const [label, phrases] of topics) {
    counts.set(label, normalized.filter((t) => phrases.some((p) => t.includes(` ${p} `))).length);
  }
  return counts;
}

// items: the feed's papers ({section, source, title, first_seen}); first_seen
// plays fetched_at. coveredSince: the earliest time the items fully cover; a
// trend needs the whole previous window, so it is skipped when that is later.
export function corpusObservations({ items = [], topics = [], now = Date.now(), windowDays = 4, limit = 6000,
  coveredSince = null } = {}) {
  try { return corpusObservationsUnsafe(items, topics, now, windowDays, limit, coveredSince); } catch { return []; }
}

function corpusObservationsUnsafe(items, topics, now, windowDays, limit, coveredSince) {
  windowDays = Math.max(1, Math.trunc(windowDays));
  limit = Math.trunc(limit);
  if (limit <= 0) return [];
  const cutoff = now - windowDays * DAY, previousCutoff = cutoff - windowDays * DAY;
  const research = items.filter((it) => it?.section === "research").map((it) => ({ source: it.source, title: it.title,
    at: utcTime(it.first_seen ?? it.fetched_at) })).filter((it) => it.at != null);
  const newest = (rows) => rows.map((r, i) => [r, i]).sort((a, b) => b[0].at - a[0].at || a[1] - b[1]).map(([r]) => r)
    .slice(0, limit + 1);
  const currentRows = newest(research.filter((r) => r.at >= cutoff && r.at <= now));
  const earlierRows = coveredSince != null && previousCutoff < coveredSince ? []
    : newest(research.filter((r) => r.at >= previousCutoff && r.at < cutoff));
  const currentTruncated = currentRows.length > limit, earlierTruncated = earlierRows.length > limit;
  const current = currentRows.slice(0, limit), earlier = earlierRows.slice(0, limit);
  if (!current.length) return [];
  const out = [];
  const currentTitles = current.map((r) => String(r.title || "")), priorTitles = earlier.map((r) => String(r.title || ""));
  const ranked = [...topicCounts(currentTitles, topics)].filter(([, n]) => n).map((e, i) => [e, i])
    .sort((a, b) => b[0][1] - a[0][1] || a[1] - b[1]).map(([e]) => e);
  if (ranked.length >= 2) {
    const [[topTerm, topN], [secondTerm, secondN]] = ranked;
    const scope = currentTruncated ? `In a sample of the latest ${thousands(current.length)} research papers`
      : `Across ${thousands(current.length)} newly fetched research papers`;
    out.push(`${FEED_PREFIX}${scope}, ${topTerm} shows up ${topN} ${plural(topN, "time")} and ${secondTerm} ${secondN}.`);
  }
  if (priorTitles.length && !currentTruncated && !earlierTruncated) {
    const prior = topicCounts(priorTitles, topics);
    for (const [term, countNow] of ranked.slice(0, 6)) {
      const before = prior.get(term) || 0;
      if (before >= 3 && countNow >= 3) {
        const change = (countNow - before) / before;
        if (Math.abs(change) >= 0.5) {
          out.push(`${FEED_PREFIX}Mentions of ${term} are ${change > 0 ? "up" : "down"} ${pyFixed(Math.abs(change) * 100, 0)}% `
            + `against the previous ${windowDays} days (${before} to ${countNow}).`);
          break;
        }
      }
    }
  }
  const sourceCounts = new Map();
  for (const r of current) sourceCounts.set(String(r.source || ""), (sourceCounts.get(String(r.source || "")) || 0) + 1);
  const [busiest, n] = [...sourceCounts].reduce((best, e) => (e[1] > best[1] ? e : best));
  out.push(currentTruncated
    ? `${FEED_PREFIX}${busiest} supplied ${thousands(n)} papers in that ${thousands(current.length)}-title sample.`
    : `${FEED_PREFIX}${busiest} alone posted ${thousands(n)} papers in the last ${windowDays} days. You will see a handful.`);
  const quiet = [...sourceCounts.values()].filter((c) => c === 1).length;
  if (quiet) {
    const scope = currentTruncated ? "appeared exactly once in that sample" : "contributed exactly one paper this window";
    out.push(`${FEED_PREFIX}${quiet} ${plural(quiet, "source")} ${scope}.`);
  }
  const longest = current.reduce((best, r) => (codePoints(r.title || "") > codePoints(best.title || "") ? r : best));
  const words = pySplit(String(longest.title || "")).length;
  if (words >= 20) {
    out.push(`${FEED_PREFIX}The longest title in the ${currentTruncated ? "sample" : "window"} runs to ${words} words. `
      + "Pip counted them so you do not have to.");
  }
  return out;
}

// ---- tea_live.py: combinatorial jokes ------------------------------------------------------

export function generatedJokes(count, day, exclude = new Set()) {
  try { return generatedJokesUnsafe(count, day, exclude); } catch { return []; }
}

function generatedJokesUnsafe(count, day, exclude) {
  if (count <= 0) return [];
  const seed = BigInt(`0x${sha256Hex(String(day)).slice(0, 16)}`);
  const n = BigInt(TEMPLATES.length);
  const out = [], usedTemplates = new Set(), usedPerspectives = new Set();
  const stride = 1n + (seed % (n - 1n));
  let index = seed % n;
  const occasions = SLOTS.occasion;
  for (let step = 0; step < TEMPLATES.length * 3; step += 1) {
    if (out.length >= count) break;
    const templateIndex = Number(index % n);
    index += stride;
    if (usedTemplates.has(templateIndex)) continue;
    const [slot, template] = TEMPLATES[templateIndex];
    const perspectives = SLOT_PERSPECTIVES[slot];
    const base = seed / BigInt(templateIndex + 1) + BigInt(step);
    const start = Number(base % BigInt(perspectives.length));
    let perspective = null;
    for (let offset = 0; offset < perspectives.length; offset += 1) {
      const candidate = perspectives[(start + offset) % perspectives.length];
      if (!usedPerspectives.has(candidate)) { perspective = candidate; break; }
    }
    if (perspective == null) continue;
    const values = SLOTS[slot];
    const value = values[Number(base % BigInt(values.length))];
    const occasion = occasions[Number((seed / 7n + BigInt(step)) % BigInt(occasions.length))];
    let body = template.replaceAll("{x}", value).replaceAll("{occasion}", occasion);
    body = body[0].toUpperCase() + body.slice(1);
    const text = `${JOKE_PREFIX}${perspective} — ${body}`;
    if (exclude.has(text) || out.includes(text)) continue;
    usedTemplates.add(templateIndex);
    usedPerspectives.add(perspective);
    out.push(text);
  }
  return out;
}
