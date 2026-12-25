(function (root) {
  'use strict';

  const TYPES = ['single', 'multiple', 'judge'];
  const DAY_MS = 86400000;
  const NEW_TARGET = { single: 26, multiple: 13, judge: 9 };
  const COOLDOWN_EXAMS = [0, 2, 4, 8, 15, 25];
  const COOLDOWN_DAYS = [0, 2, 4, 8, 15, 30];
  const STREAK_WEIGHTS = [12, 5, 2.5, 1, 0.4, 0.15];

  function emptyProgress() {
    return { version: 1, examCount: 0, questions: {}, coverage: {} };
  }

  function normalizeProgress(value) {
    const progress = value && typeof value === 'object' && !Array.isArray(value) ? value : emptyProgress();
    if (!progress.questions || typeof progress.questions !== 'object') progress.questions = {};
    if (!progress.coverage || typeof progress.coverage !== 'object') progress.coverage = {};
    progress.examCount = Number(progress.examCount) || 0;
    progress.version = progress.version || 1;
    return progress;
  }

  function coverageKey(q) {
    return q.type + '|' + (q.knowledgePointId || 'unknown');
  }

  function shuffle(array, random) {
    const copy = [...array];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  function isSeen(state) {
    return Boolean(state && state.seen > 0);
  }

  function isReviewReady(state, examNo, now) {
    if (!isSeen(state)) return false;
    if (state.lastResult === 'wrong') return true;
    const level = Math.min(Number(state.streak) || 0, COOLDOWN_EXAMS.length - 1);
    const examGap = examNo - (Number(state.lastSeenExam) || 0);
    const dayGap = (now - (Number(state.lastSeenAt) || 0)) / DAY_MS;
    return examGap >= COOLDOWN_EXAMS[level] || dayGap >= COOLDOWN_DAYS[level];
  }

  function reviewWeight(q, state, progress, examNo) {
    if (!isSeen(state)) return 0;
    const level = Math.min(Number(state.streak) || 0, STREAK_WEIGHTS.length - 1);
    let weight = state.lastResult === 'wrong' ? STREAK_WEIGHTS[0] : STREAK_WEIGHTS[level];
    weight *= 1 + Math.min(30, Math.max(0, examNo - (Number(state.lastSeenExam) || 0))) * 0.05;
    const coverageAge = examNo - (Number(progress.coverage[coverageKey(q)]) || 0);
    weight *= 1 + Math.min(30, Math.max(0, coverageAge)) * 0.025;
    return weight;
  }

  function weightedPick(items, count, weightFn, random) {
    const remaining = items.slice();
    const picked = [];
    while (picked.length < count && remaining.length) {
      const weights = remaining.map((item) => Math.max(0, weightFn(item)));
      const total = weights.reduce((a, b) => a + b, 0);
      if (!(total > 0)) break;
      let roll = random() * total;
      let index = remaining.length - 1;
      for (let i = 0; i < remaining.length; i++) {
        roll -= weights[i];
        if (roll <= 0) { index = i; break; }
      }
      picked.push(remaining.splice(index, 1)[0]);
    }
    return picked;
  }

  // Never-seen questions come first, distributed over knowledge points that have
  // gone longest without an appearance. Never let one knowledge point dominate a pass.
  function newCandidates(type, count, poolByType, progress, random, excluded, touchedKps) {
    if (count <= 0) return [];
    const unseen = poolByType[type].filter((q) => {
      const state = progress.questions[q.id];
      return !isSeen(state) && !excluded.has(q.id);
    });
    const grouped = new Map();
    for (const q of unseen) {
      const key = q.knowledgePointId || 'unknown';
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(q);
    }
    const groups = [...grouped.entries()].map(([key, items]) => ({
      key,
      lastSeen: Number(progress.coverage[type + '|' + key]) || 0,
      tie: random(),
      items: shuffle(items, random),
    }));
    const touched = touchedKps || new Set();
    groups.sort((a, b) => (touched.has(a.key) ? 1 : 0) - (touched.has(b.key) ? 1 : 0)
      || a.lastSeen - b.lastSeen || a.tie - b.tie);
    const picked = [];
    while (picked.length < count) {
      let any = false;
      for (const group of groups) {
        if (picked.length >= count) break;
        if (!group.items.length) continue;
        picked.push(group.items.pop());
        any = true;
      }
      if (!any) break;
      if (groups.length > 1) groups.push(groups.shift());
    }
    return picked;
  }

  // Start with a daily-life-sized new-question target. Review slots are filled
  // from due questions (wrong answers first, then older low-streak questions).
  function selectForType(type, quota, poolByType, progress, examNo, now, random) {
    const chosen = [];
    const excluded = new Set();
    const touchedKps = new Set();
    const add = (items) => {
      for (const q of items) {
        if (!excluded.has(q.id)) {
          excluded.add(q.id);
          chosen.push(q);
          touchedKps.add(q.knowledgePointId || 'unknown');
        }
      }
    };

    add(newCandidates(type, Math.min(quota, NEW_TARGET[type]), poolByType, progress, random, excluded));

    const seen = poolByType[type].filter((q) => !excluded.has(q.id) && isSeen(progress.questions[q.id]));
    const ready = seen.filter((q) => isReviewReady(progress.questions[q.id], examNo, now));
    if (chosen.length < quota) {
      add(weightedPick(
        ready,
        quota - chosen.length,
        (q) => reviewWeight(q, progress.questions[q.id], progress, examNo),
        random,
      ));
    }

    // If review is not due yet, use more unseen questions rather than violating
    // the spacing rule of a question that was answered correctly.
    if (chosen.length < quota) {
      add(newCandidates(type, quota - chosen.length, poolByType, progress, random, excluded, touchedKps));
    }

    // All candidates are locked by cooldown (possible only after extremely
    // intensive practice). Use the least recently seen ones as a last resort.
    if (chosen.length < quota) {
      const rest = poolByType[type].filter((q) => !excluded.has(q.id));
      rest.sort((a, b) => {
        const sa = progress.questions[a.id] || {};
        const sb = progress.questions[b.id] || {};
        return (Number(sa.lastSeenExam) || 0) - (Number(sb.lastSeenExam) || 0) || random() - 0.5;
      });
      add(rest.slice(0, quota - chosen.length));
    }
    return shuffle(chosen.slice(0, quota), random);
  }

  // Preserve the old "every chapter gets at least one question" promise without
  // giving up the knowledge-point rotation. Swap a redundant review question
  // for a question from the missing chapter, keeping type quotas intact.
  function ensureChapterCoverage(selected, questions, progress, examNo, now, random) {
    const chapters = [...new Set(questions.map((q) => q.chapter))];
    const counts = {};
    for (const chapter of chapters) counts[chapter] = selected.filter((q) => q.chapter === chapter).length;
    const selectedIds = new Set(selected.map((q) => q.id));

    for (const chapter of chapters) {
      if (counts[chapter] > 0) continue;
      const candidates = questions.filter((q) => q.chapter === chapter && !selectedIds.has(q.id));
      // Unseen questions from the least-covered knowledge points first.
      candidates.sort((a, b) => {
        const sa = progress.questions[a.id];
        const sb = progress.questions[b.id];
        const seenDiff = (isSeen(sa) ? 1 : 0) - (isSeen(sb) ? 1 : 0);
        if (seenDiff) return seenDiff;
        const ca = Number(progress.coverage[coverageKey(a)]) || 0;
        const cb = Number(progress.coverage[coverageKey(b)]) || 0;
        if (ca !== cb) return ca - cb;
        return random() - 0.5;
      });
      for (const candidate of candidates) {
        const victims = selected.filter((q) => q.type === candidate.type && counts[q.chapter] > 1);
        if (!victims.length) continue;
        victims.sort((a, b) => {
          const sa = progress.questions[a.id] || {};
          const sb = progress.questions[b.id] || {};
          // Keep brand-new questions on the page and replace the most familiar review item.
          const newDiff = (isSeen(sa) ? 1 : 0) - (isSeen(sb) ? 1 : 0);
          if (newDiff) return newDiff;
          return (Number(sb.streak) || 0) - (Number(sa.streak) || 0) || random() - 0.5;
        });
        const victim = victims[0];
        const index = selected.indexOf(victim);
        selected[index] = candidate;
        selectedIds.delete(victim.id);
        selectedIds.add(candidate.id);
        counts[victim.chapter]--;
        counts[chapter]++;
        break;
      }
    }
  }

  function createExam(questions, inputProgress, options) {
    const settings = options || {};
    const progress = normalizeProgress(inputProgress);
    const examNo = progress.examCount + 1;
    const now = Number(settings.now) || Date.now();
    const random = typeof settings.random === 'function' ? settings.random : Math.random;
    const poolByType = { single: [], multiple: [], judge: [] };
    for (const q of questions) if (poolByType[q.type]) poolByType[q.type].push(q);

    const byType = {};
    for (const type of TYPES) {
      const target = type === 'single' ? 40 : type === 'multiple' ? 15 : 10;
      byType[type] = selectForType(type, target, poolByType, progress, examNo, now, random);
    }

    const selected = byType.single.concat(byType.multiple, byType.judge);
    ensureChapterCoverage(selected, questions, progress, examNo, now, random);
    let newCount = 0;
    let reviewCount = 0;
    let wrongCount = 0;
    for (const q of selected) {
      const state = progress.questions[q.id];
      if (isSeen(state)) {
        reviewCount++;
        if (state.lastResult === 'wrong') wrongCount++;
      } else {
        newCount++;
      }
    }
    return {
      examNo,
      questions: selected,
      composition: { newCount, reviewCount, wrongCount },
    };
  }

  function recordExam(inputProgress, questions, correctness, options) {
    const settings = options || {};
    const progress = normalizeProgress(inputProgress);
    const examNo = Number(settings.examNo) || progress.examCount + 1;
    const now = Number(settings.now) || Date.now();
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const previous = progress.questions[q.id] || {};
      const ok = Boolean(correctness[i]);
      progress.questions[q.id] = {
        seen: (Number(previous.seen) || 0) + 1,
        correct: (Number(previous.correct) || 0) + (ok ? 1 : 0),
        wrong: (Number(previous.wrong) || 0) + (ok ? 0 : 1),
        streak: ok ? (Number(previous.streak) || 0) + 1 : 0,
        lastSeenExam: examNo,
        lastSeenAt: now,
        lastResult: ok ? 'correct' : 'wrong',
      };
      progress.coverage[coverageKey(q)] = examNo;
    }
    progress.examCount = examNo;
    return progress;
  }

  function summary(questions, inputProgress) {
    const progress = normalizeProgress(inputProgress);
    let seen = 0;
    let mastered = 0;
    for (const q of questions) {
      const state = progress.questions[q.id];
      if (!isSeen(state)) continue;
      seen++;
      if (state.lastResult === 'correct' && Number(state.streak) >= 4) mastered++;
    }
    const combos = new Set(questions.map(coverageKey));
    let covered = 0;
    for (const key of combos) if (Number(progress.coverage[key]) > 0) covered++;
    return { total: questions.length, seen, mastered, coveredCombos: covered, totalCombos: combos.size, examCount: progress.examCount };
  }

  root.StudyEngine = {
    emptyProgress,
    normalizeProgress,
    createExam,
    recordExam,
    summary,
    coverageKey,
    isReviewReady,
    reviewWeight,
  };
})(typeof window !== 'undefined' ? window : globalThis);
