/**
 * VoxKey AI — Shared Accent Memory, Word Predictions, Voice Commands & Settings Defaults
 * Exposed as window.VoxKeyEngine (in content/pages) and globalThis.VoxKeyEngine (in service worker/module).
 */
(function (root) {
  'use strict';

  const DEFAULT_SETTINGS = {
    // Voice engine: 'auto' | 'browser' | 'groq' | 'deepgram'
    engine: 'auto',
    // Output style: 'exact' | 'clean' | 'polish'
    aiMode: 'clean',
    // Whether AI Context Proofreader runs (requires Groq key)
    aiProofreadEnabled: true,
    // Mixed-language / ESL Rescue mode
    eslRescueEnabled: false,
    // Optional native language hint for accent tuning (e.g. 'Spanish', 'Hindi', 'Tagalog', 'Arabic', '')
    nativeLanguage: '',
    // Recognition language code
    speechLang: 'en-US',
    // Hands-free auto-stop on silence in Groq Burst mode (seconds, 0 = manual tap to stop)
    autoStopSilenceSec: 1.1,
    // Voice editing commands ("new line", "delete last sentence", "scratch that")
    voiceCommandsEnabled: true,
    // Keyboard UI preferences
    dockMode: 'docked', // 'docked' | 'floating'
    autoLiftPage: true, // lifts bottom chat boxes (Antigravity, Gemini, ChatGPT) above docked keyboard
    autoOpenOnFocus: false, // keep subtle floating button unless user turns on auto-open
    showLauncherPill: true,
    keySize: 'medium', // 'compact' | 'medium' | 'large'
    soundClicks: false,
    // API Keys (stored ONLY locally on user's Chromebook via chrome.storage.local)
    groqApiKey: '',
    deepgramApiKey: '',
    // Self-learning personal vocabulary (array of strings)
    personalWords: [
      'Chromebook',
      'Antigravity',
      'TradingView',
      'Gemini',
      'VoxKey',
      'Vault',
      'pivot'
    ],
    // Self-learning accent correction map: [{ wrong: 'axe scent', right: 'accent', count: 1 }]
    accentRules: [],
    // Quick 1-tap text snippets
    snippets: [
      { label: 'Thanks!', text: 'Thank you so much, I appreciate it!' },
      { label: 'Check this', text: 'Can you please take a quick look at this and let me know what you think?' },
      { label: 'On it', text: 'Got it, working on this right now.' },
      { label: 'Follow up', text: 'Just following up on this whenever you get a chance.' }
    ],
    // Rolling dictation history vault (latest 250 items!)
    history: [],
    // Track whether mic permission setup was completed
    micPermissionGranted: false
  };

  // Compact high-frequency English word bank for instant on-screen typing predictions (zero lag, zero network)
  const COMMON_WORDS = [
    'the','be','to','of','and','a','in','that','have','I','it','for','not','on','with','he','as','you','do','at',
    'this','but','his','by','from','they','we','say','her','she','or','an','will','my','one','all','would','there',
    'their','what','so','up','out','if','about','who','get','which','go','me','when','make','can','like','time','no',
    'just','him','know','take','people','into','year','your','good','some','could','them','see','other','than','then',
    'now','look','only','come','its','over','think','also','back','after','use','two','how','our','work','first','well',
    'way','even','new','want','because','any','these','give','day','most','us','is','are','was','were','been','has',
    'had','did','does','doing','going','getting','making','trying','looking','working','typing','speaking','voice',
    'keyboard','message','email','please','thanks','thank','hello','hey','morning','afternoon','evening','today',
    'tomorrow','yesterday','right','left','really','actually','basically','probably','definitely','awesome','great',
    'perfect','sure','okay','yes','yeah','maybe','never','always','sometimes','something','everything','nothing',
    'everyone','someone','anyone','where','why','should','might','must','need','feel','help','keep','start','stop',
    'change','check','send','share','show','tell','ask','talk','call','text','write','read','open','close','save',
    'delete','update','create','build','test','fix','issue','problem','question','answer','idea','plan','option',
    'button','screen','browser','extension','settings','account','password','website','document','folder','download',
    'install','restart','quick','fast','slow','better','best','more','much','very','pretty','still','already','again',
    'before','between','through','around','without','during','against','within','without','however','although','while',
    'since','until','unless','instead','actually','honestly','seriously','literally','exactly','different','important',
    'possible','available','simple','easy','hard','clear','clean','smart','strong','powerful','custom','personal',
    'English','language','accent','word','words','sentence','paragraph','minutes','seconds','hours','week','month'
  ];

  // Lightweight Soundex-like phonetic signature to catch accent sound-swaps locally
  function phoneticKey(word) {
    const w = String(word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!w) return '';
    // Normalize common ESL sound swaps: v/w, b/p, d/t/th, z/s, f/ph, k/c/q, j/g
    let s = w
      .replace(/ph/g, 'f')
      .replace(/th/g, 't')
      .replace(/sh|ch/g, 's')
      .replace(/ck|q/g, 'k')
      .replace(/c(?=[eiy])/g, 's')
      .replace(/c/g, 'k')
      .replace(/w/g, 'v')
      .replace(/p/g, 'b')
      .replace(/d/g, 't')
      .replace(/z/g, 's')
      .replace(/g/g, 'k')
      .replace(/j/g, 's');
    // Keep first letter + strip non-leading vowels + collapse double consonants
    const first = s[0];
    const rest = s.slice(1).replace(/[aeiouyh]/g, '');
    return (first + rest).replace(/(.)\1+/g, '$1');
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Apply user's Personal Accent Memory rules (exact phrase/word replacements, case-preserving)
   * and phonetic matching against Personal Word Bank when a word is very close.
   */
  function applyAccentMemory(text, accentRules, personalWords) {
    if (!text) return { text: '', replacements: [] };
    let out = String(text);
    const replacements = [];

    // 1. Apply explicit learned accent rules (longest wrong phrase first so multi-word rules win)
    const sortedRules = [...(accentRules || [])]
      .filter(r => r && r.wrong && r.right && r.wrong.trim().toLowerCase() !== r.right.trim().toLowerCase())
      .sort((a, b) => b.wrong.length - a.wrong.length);

    for (const rule of sortedRules) {
      const wrong = rule.wrong.trim();
      const right = rule.right.trim();
      const regex = new RegExp(`\\b${escapeRegExp(wrong)}\\b`, 'gi');
      if (regex.test(out)) {
        out = out.replace(regex, (matched) => {
          const replacement = preserveCase(matched, right);
          replacements.push({ from: matched, to: replacement });
          return replacement;
        });
      }
    }

    // 2. Capitalize exact case-insensitive matches from Personal Word Bank (e.g. 'tradingview' -> 'TradingView')
    for (const pw of (personalWords || [])) {
      const clean = String(pw || '').trim();
      if (!clean || clean === clean.toLowerCase()) continue; // only enforce casing if user gave mixed/upper case
      const regex = new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'gi');
      out = out.replace(regex, (matched) => {
        if (matched !== clean) {
          replacements.push({ from: matched, to: clean });
        }
        return clean;
      });
    }

    return { text: out, replacements };
  }

  function preserveCase(source, target) {
    // If target already has intentional internal capitals (like TradingView or iPhone), keep target exact
    if (/[a-z][A-Z]/.test(target) || (target.length > 1 && target === target.toUpperCase())) {
      return target;
    }
    if (source.length > 1 && source === source.toUpperCase()) {
      return target.toUpperCase();
    }
    if (source[0] && source[0] === source[0].toUpperCase()) {
      return target.charAt(0).toUpperCase() + target.slice(1);
    }
    return target;
  }

  /**
   * Parse voice editing commands when enabled (only triggers on clean standalone commands or trailing commands)
   */
  function parseVoiceCommand(rawText, enabled) {
    if (!enabled || !rawText) return { type: 'text', text: rawText };
    const normalized = rawText.trim().toLowerCase().replace(/[.!?,]+$/g, '').trim();

    if (normalized === 'new line' || normalized === 'next line') {
      return { type: 'command', command: 'newline' };
    }
    if (normalized === 'new paragraph' || normalized === 'next paragraph') {
      return { type: 'command', command: 'paragraph' };
    }
    if (normalized === 'scratch that' || normalized === 'undo that' || normalized === 'delete last' || normalized === 'undo last') {
      return { type: 'command', command: 'undo_last_dictation' };
    }
    if (normalized === 'delete last sentence' || normalized === 'delete sentence') {
      return { type: 'command', command: 'delete_sentence' };
    }
    if (normalized === 'delete last word' || normalized === 'delete word' || normalized === 'backspace') {
      return { type: 'command', command: 'delete_word' };
    }
    if (normalized === 'clear all' || normalized === 'clear box') {
      return { type: 'command', command: 'clear_all' };
    }

    // Inline punctuation verbalizations (only when spoken clearly)
    let text = rawText
      .replace(/\bcomma\b/gi, ',')
      .replace(/\bquestion mark\b/gi, '?')
      .replace(/\bexclamation mark\b/gi, '!')
      .replace(/\bexclamation point\b/gi, '!')
      .replace(/\s+([,?!.])/g, '$1');

    return { type: 'text', text };
  }

  /**
   * Local ultra-fast word predictions while typing on the on-screen keyboard
   */
  function getPredictions(prefix, personalWords, accentRules) {
    const clean = String(prefix || '').trim();
    if (!clean) {
      return ['I', 'The', 'Thanks', 'Please'];
    }
    const lower = clean.toLowerCase();
    const pool = new Set();

    // Prioritize personal words & learned right-words first
    for (const w of (personalWords || [])) {
      if (w && String(w).toLowerCase().startsWith(lower)) pool.add(String(w).trim());
    }
    for (const r of (accentRules || [])) {
      if (r && r.right && r.right.toLowerCase().startsWith(lower)) pool.add(r.right.trim());
    }
    for (const w of COMMON_WORDS) {
      if (w.toLowerCase().startsWith(lower)) pool.add(w);
      if (pool.size >= 6) break;
    }

    // Phonetic fuzzy suggestions if prefix >= 3 chars and < 4 prefix matches
    if (pool.size < 4 && lower.length >= 3) {
      const pKey = phoneticKey(lower);
      for (const w of [...(personalWords || []), ...COMMON_WORDS]) {
        if (phoneticKey(w) === pKey) {
          pool.add(w);
          if (pool.size >= 5) break;
        }
      }
    }

    const result = Array.from(pool).slice(0, 4);
    if (result.length === 0 && clean) {
      return [clean];
    }
    return result;
  }

  // Common ESL / accent sound-alike confusion pairs so local unsure-word suggestions help immediately
  const COMMON_CONFUSIONS = {
    payment: ['pivot', 'pavement'],
    pavement: ['pivot', 'payment'],
    wall: ['Vault', 'well', 'call'],
    volt: ['Vault', 'vote'],
    fault: ['Vault'],
    wick: ['week', 'weak'],
    week: ['wick', 'weak'],
    bar: ['bear', 'buy'],
    bear: ['bar', 'pair'],
    bull: ['pull', 'full'],
    pull: ['bull', 'pool'],
    box: ['bucks', 'blocks'],
    short: ['chart', 'shirt'],
    chart: ['short', 'chat'],
    live: ['leave', 'life'],
    leave: ['live', 'leaf'],
    price: ['prize', 'press'],
    sell: ['cell', 'sale'],
    buy: ['by', 'bye'],
    candle: ['handle', 'cancel'],
    edge: ['age', 'each'],
    accent: ['axe scent', 'ascent'],
    scent: ['accent', 'sent'],
    sheet: ['shift', 'seat'],
    still: ['steal', 'steel'],
    feel: ['fill', 'fell'],
    fill: ['feel', 'full'],
    back: ['bag', 'pack'],
    pack: ['back', 'pick'],
    test: ['text', 'taste'],
    text: ['test', 'tax'],
    right: ['write', 'ride'],
    write: ['right', 'ride'],
    here: ['hear', 'hair'],
    hear: ['here', 'year']
  };

  function findAltsForWord(word, personalWords) {
    const bare = String(word || '').replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');
    if (!bare) return [];
    const lower = bare.toLowerCase();
    const out = [];
    const seen = new Set([lower]);

    if (COMMON_CONFUSIONS[lower]) {
      for (const c of COMMON_CONFUSIONS[lower]) {
        if (!seen.has(c.toLowerCase())) {
          seen.add(c.toLowerCase());
          out.push(c);
        }
      }
    }

    const pKey = phoneticKey(bare);
    for (const pw of [...(personalWords || []), ...COMMON_WORDS]) {
      const clean = String(pw || '').trim();
      if (!clean || seen.has(clean.toLowerCase())) continue;
      if (pKey && phoneticKey(clean) === pKey) {
        seen.add(clean.toLowerCase());
        out.push(clean);
      }
      if (out.length >= 5) break;
    }

    return out.slice(0, 5);
  }

  /**
   * Find smart alternative words for a spoken phrase:
   * 1. AI-flagged uncertain words (highest priority!)
   * 2. Recognizer alternate hypotheses (from Web Speech API)
   * 3. Phonetic & sound-alike matches against Personal Word Bank + common ESL confusions
   */
  function buildWordSuggestions(finalText, rawAlternatives, personalWords, aiUncertain = []) {
    const chips = [];
    const seen = new Set([finalText.trim().toLowerCase()]);

    // 1. AI Context Brain uncertain words (e.g., payment -> [pivot, pavement])
    for (const item of (aiUncertain || [])) {
      const wrong = String(item && item.word || '').trim();
      const alts = Array.isArray(item && item.alts) ? item.alts : [];
      if (!wrong) continue;
      for (const alt of alts.slice(0, 2)) {
        const right = String(alt || '').trim();
        if (!right || right.toLowerCase() === wrong.toLowerCase()) continue;
        const key = `${wrong.toLowerCase()}->${right.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          chips.push({ kind: 'uncertain', label: `${wrong} → ${right}?`, wrong, right });
        }
      }
    }

    // 2. Recognizer alternate hypotheses (from Web Speech API)
    for (const alt of (rawAlternatives || [])) {
      const t = String(alt || '').trim();
      if (t && !seen.has(t.toLowerCase())) {
        seen.add(t.toLowerCase());
        chips.push({ kind: 'phrase', label: t, wrong: finalText.trim(), right: t });
      }
      if (chips.length >= 5) break;
    }

    // 3. Phonetic matches against user's Personal Word Bank + common ESL sound-alike pairs
    const words = finalText.trim().split(/\s+/);
    const personalList = (personalWords || []).filter(Boolean);
    for (const w of words) {
      const bare = w.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');
      if (bare.length < 3) continue;
      const lower = bare.toLowerCase();
      const pKey = phoneticKey(bare);

      for (const pw of personalList) {
        if (pw.toLowerCase() === lower) continue;
        if (phoneticKey(pw) === pKey) {
          const key = `${lower}->${pw.toLowerCase()}`;
          if (!seen.has(key)) {
            seen.add(key);
            chips.push({ kind: 'uncertain', label: `${bare} → ${pw}?`, wrong: bare, right: pw });
          }
        }
      }

      if (COMMON_CONFUSIONS[lower]) {
        for (const cand of COMMON_CONFUSIONS[lower]) {
          // Prioritize candidates that are also in personalWords or top entry
          const isPersonal = personalList.some(p => p.toLowerCase() === cand.toLowerCase());
          if (!isPersonal && chips.length >= 3) continue;
          const key = `${lower}->${cand.toLowerCase()}`;
          if (!seen.has(key)) {
            seen.add(key);
            chips.push({ kind: 'uncertain', label: `${bare} → ${cand}?`, wrong: bare, right: cand });
          }
        }
      }

      if (chips.length >= 5) break;
    }

    return chips.slice(0, 5);
  }

  /**
   * Basic local text cleanup when user does not have a Groq AI key (fast regex cleanups)
   */
  function localCleanText(text, aiMode) {
    let s = String(text || '').trim();
    if (!s) return '';
    if (aiMode === 'clean' || aiMode === 'polish') {
      s = s.replace(/\b(um+|uh+|er+|ah+)\b[,\s]*/gi, ' ');
      s = s.replace(/\b(\w+)\s+\1\b/gi, '$1');
      s = s.replace(/\s{2,}/g, ' ').trim();
    }
    s = s.replace(/\bi\b/g, 'I').replace(/\bi'([a-z]+)/gi, "I'$1");
    return s;
  }

  root.VoxKeyEngine = {
    DEFAULT_SETTINGS,
    phoneticKey,
    applyAccentMemory,
    parseVoiceCommand,
    getPredictions,
    findAltsForWord,
    buildWordSuggestions,
    localCleanText
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
