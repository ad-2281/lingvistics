// public/js/homeworkRunner.js
// Renders homework exercises, manages attempts/retakes, supports both server-side
// grading RPC and client self-contained JS grading with isolated CSS/JS execution.

import { supabase } from './supabaseClient.js';
import {
  scopeCss,
  executeScopedScript,
  cleanupScopesByPrefix,
  removeLeakedCommentNodes
} from './contentSandbox.js';

const SELF_CONTAINED_MARKERS = [
  '{{ALLOW_RETAKES}}',
  'homeworkKey',
  'gradeHomework',
  'checkHomework',
  'checkAnswers',
  'autoGrade'
];

function isSelfContainedExercise(exercise) {
  const js = exercise?.scoped_js || '';
  return SELF_CONTAINED_MARKERS.some(marker => js.includes(marker));
}

function getLocalAttemptKey(userId, exerciseId) {
  return `lingvistics_sc_attempt_${userId}_${exerciseId}`;
}

function loadLocalAttempt(userId, exerciseId) {
  try {
    const raw = localStorage.getItem(getLocalAttemptKey(userId, exerciseId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveLocalAttempt(userId, exerciseId, payload) {
  try {
    localStorage.setItem(getLocalAttemptKey(userId, exerciseId), JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Loads and renders all homework exercises for a given lesson.
 * @param {HTMLElement} container
 * @param {Object} lesson
 * @param {Object} profile
 */
export async function renderHomework(container, lesson, profile) {
  if (!container || !lesson) return;

  cleanupScopesByPrefix('homework-');

  container.innerHTML = `
    <div class="homework-runner-container max-w-5xl mx-auto pb-16">
      
      <!-- Header -->
      <div class="pb-4 mb-6 border-b border-slate-200">
        <span class="text-xs uppercase tracking-wider font-extrabold text-purple-600 block mb-1">
          Temă pentru Acasă
        </span>
        <h1 class="text-2xl sm:text-3xl font-black text-slate-900 tracking-tight">
          ${lesson.title} — Teme & Evaluare
        </h1>
        <p class="text-sm text-slate-600 mt-1">
          Rezolvați cerințele de mai jos.
        </p>
      </div>

      <!-- Loading State -->
      <div id="hw-loading" class="text-center py-12 text-slate-400">
        <svg class="animate-spin h-8 w-8 mx-auto mb-2 text-purple-600" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
        </svg>
        <span class="text-sm font-medium">Se încarcă cerințele temei...</span>
      </div>

      <!-- Homework Exercises Mount -->
      <div id="hw-exercises-list" class="space-y-8 hidden"></div>

    </div>
  `;

  const loadingEl = container.querySelector('#hw-loading');
  const listEl = container.querySelector('#hw-exercises-list');

  try {
    // 1. Fetch homework exercises for this lesson
    const { data: exercises, error: exErr } = await supabase
      .from('exercises')
      .select('*')
      .eq('lesson_id', lesson.id)
      .eq('category', 'homework')
      .order('order_index');

    if (exErr) throw exErr;

    if (!exercises || exercises.length === 0) {
      loadingEl.innerHTML = `
        <div class="bg-slate-50 border border-slate-200 rounded-2xl p-8 text-center">
          <p class="text-slate-500 font-medium">Nu există teme alocate pentru această lecție.</p>
        </div>
      `;
      return;
    }

    // 2. Fetch user's existing server submissions for these exercises
    const exerciseIds = exercises.map(e => e.id);
    const { data: submissions } = await supabase
      .from('submissions')
      .select('*')
      .eq('user_id', profile.id)
      .in('exercise_id', exerciseIds)
      .order('attempt_number', { ascending: false });

    loadingEl.classList.add('hidden');
    listEl.classList.remove('hidden');
    listEl.innerHTML = '';

    // Render each homework exercise
    exercises.forEach(ex => {
      const exSubs = (submissions || []).filter(s => s.exercise_id === ex.id);
      const latestSub = exSubs.length > 0 ? exSubs[0] : null;
      const attemptCount = exSubs.length;

      const card = renderExerciseCard(ex, latestSub, attemptCount, profile);
      listEl.appendChild(card);
    });

  } catch (err) {
    loadingEl.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-2xl p-6 text-center text-red-800">
        <p class="font-bold">Eroare la încărcarea temei:</p>
        <p class="text-sm mt-1">${err.message}</p>
      </div>
    `;
  }
}

/**
 * Builds the exercise card element with attempt metadata and form handlers.
 */
function renderExerciseCard(exercise, latestSubmission, serverAttemptCount, profile) {
  const card = document.createElement('div');
  card.className = "bg-white border border-slate-200 rounded-2xl p-6 shadow-sm";
  card.id = `exercise-card-${exercise.id}`;

  const selfContained = isSelfContainedExercise(exercise);
  const localAttempt = selfContained ? loadLocalAttempt(profile.id, exercise.id) : null;

  const allowRetakes = exercise.allow_retakes === true;
  const maxAttempts = typeof exercise.max_attempts === 'number' ? exercise.max_attempts : 1;
  const revealOnExhausted = true;
  const effectiveAttemptCount = selfContained
    ? Math.max(serverAttemptCount, localAttempt?.attemptsUsed || 0)
    : serverAttemptCount;
  const hasSubmissions = effectiveAttemptCount > 0;

  // Can user submit now?
  let canSubmit = true;
  if (hasSubmissions) {
    if (!allowRetakes) {
      canSubmit = false;
    } else if (maxAttempts > 0 && effectiveAttemptCount >= maxAttempts) {
      canSubmit = false;
    }
  }

  // Attempt Policy Badge text
  let policyBadge = "";
  if (!allowRetakes) {
    policyBadge = `<span class="px-2.5 py-1 bg-slate-100 text-slate-700 rounded-full text-xs font-semibold">O singură trimitere permisă</span>`;
  } else if (maxAttempts === 0) {
    policyBadge = `<span class="px-2.5 py-1 bg-blue-50 text-blue-700 rounded-full text-xs font-semibold">Reîncercări nelimitate (Încercarea ${effectiveAttemptCount + 1})</span>`;
  } else {
    policyBadge = `<span class="px-2.5 py-1 bg-purple-50 text-purple-700 rounded-full text-xs font-semibold">Încercarea ${Math.min(effectiveAttemptCount + (canSubmit ? 1 : 0), maxAttempts)} din ${maxAttempts}</span>`;
  }

  // Score Badge (ensure #total-score-val exists for self-contained exercises whose <header> was stripped)
  const promptHasTotalScoreVal = (exercise.prompt_html || '').includes('id="total-score-val"');
  let scoreBadge = "";
  if (latestSubmission) {
    const isOverride = latestSubmission.manual_override_score !== null;
    scoreBadge = `
      <span class="px-3 py-1 bg-emerald-100 text-emerald-900 rounded-xl text-sm font-black inline-flex items-center gap-1.5 shadow-sm">
        <svg class="w-4 h-4 text-emerald-600" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clip-rule="evenodd"/></svg>
        Punctaj: ${latestSubmission.final_score} / ${exercise.max_score} p. ${isOverride ? '(Corectat manual)' : ''}
      </span>
    `;
  } else if (selfContained && !promptHasTotalScoreVal) {
    const savedScore = localAttempt?.scoreText || `— / ${exercise.max_score}`;
    scoreBadge = `
      <span class="px-3.5 py-1.5 bg-slate-900 text-white rounded-xl text-sm font-black inline-flex items-center gap-1.5 shadow-sm">
        Punctaj Obținut: <span id="total-score-val" class="text-sky-300">${savedScore}</span> p.
      </span>
    `;
  }

  // Teacher Feedback Banner (if any)
  let feedbackBanner = "";
  if (latestSubmission && (latestSubmission.teacher_feedback || latestSubmission.manual_override_score !== null)) {
    feedbackBanner = `
      <div class="mb-5 bg-amber-50 border border-amber-300 rounded-xl p-4 text-sm text-amber-950">
        <div class="font-bold flex items-center gap-1.5 mb-1 text-amber-900">
          <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clip-rule="evenodd"/></svg>
          Comentariul Profesorului:
        </div>
        <div>${latestSubmission.teacher_feedback || 'Nota a fost revizuită manual de către profesor.'}</div>
      </div>
    `;
  }

  const wrapperTag = selfContained ? 'div' : 'form';
  const wrapperAttrs = selfContained
    ? 'class="hw-form space-y-4"'
    : 'class="hw-form space-y-4" onsubmit="return false;"';

  card.innerHTML = `
    <!-- Top Metadata -->
    <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-4 mb-4 border-b border-slate-100 gap-2">
      <div>
        <h2 class="text-xl font-bold text-slate-900">${exercise.title}</h2>
        <div class="flex flex-wrap items-center gap-2 mt-1">
          ${policyBadge}
          <span class="text-xs text-slate-400">Total: ${exercise.max_score} puncte</span>
        </div>
      </div>
      <div>
        ${scoreBadge}
      </div>
    </div>

    ${feedbackBanner}

    <!-- Exercise Content Mount -->
    <${wrapperTag} ${wrapperAttrs}>
      <div class="exercise-prompt-mount ${selfContained ? '' : 'prose'} max-w-none">
        ${exercise.prompt_html}
      </div>

      <div class="hw-result-alert hidden mt-4 p-4 rounded-xl text-sm font-semibold"></div>

      ${
        selfContained
          ? `
            <div class="pt-3 border-t border-slate-100 text-xs text-slate-500 hw-sc-status">
              ${
                !canSubmit
                  ? `<span class="text-amber-700 font-semibold">⚠️ Ați atins numărul maxim de încercări. Răspunsurile sunt în mod doar-citire.</span>`
                  : `<span>Folosiți butonul de verificare din exercițiu pentru a calcula punctajul.</span>`
              }
            </div>
          `
          : `
            <!-- Action Button Area (Server-side graded exercises) -->
            <div class="pt-4 border-t border-slate-100 flex items-center justify-between">
              <div class="text-xs text-slate-500">
                ${
                  !canSubmit
                    ? `<span class="text-slate-500 font-medium">⚠️ Trimiterea este blocată (a fost atins numărul maxim de încercări). Răspunsurile sunt în mod doar-citire.</span>`
                    : `Toate răspunsurile sunt înregistrate la trimitere.`
                }
              </div>

              <button type="button" class="btn-submit-hw px-6 py-2.5 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-xl shadow-md transition inline-flex items-center gap-2 ${
                !canSubmit ? 'hidden' : ''
              }">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>
                <span>Trimite Tema</span>
              </button>
            </div>
          `
      }
    </${wrapperTag}>
  `;

  const promptMount = card.querySelector('.exercise-prompt-mount');

  // Remove leaked HTML comments from older ingestion runs
  removeLeakedCommentNodes(promptMount);

  // Inject strictly scoped CSS (cannot leak to app header/sidebar/other cards)
  if (exercise.scoped_css) {
    const styleEl = document.createElement('style');
    styleEl.textContent = scopeCss(exercise.scoped_css, `#exercise-card-${exercise.id}`);
    card.appendChild(styleEl);
  }

  // Keep special-character helper bars pinned below the 48px tabs bar while scrolling
  promptMount.querySelectorAll('.char-bar, .char-keyboard').forEach(bar => {
    bar.style.position = 'sticky';
    bar.style.top = '56px';
    bar.style.zIndex = '15';
  });

  // Populate past answers before running JS so exhausted self-contained exercises can grade/reveal them
  const pastAnswers = latestSubmission?.answers_json || localAttempt?.answers || null;
  if (pastAnswers) {
    const inputs = card.querySelectorAll('input, select, textarea');
    inputs.forEach(input => {
      const key = input.name || input.dataset.questionKey || input.id;
      if (key && pastAnswers[key] !== undefined) {
        input.value = pastAnswers[key];
      }
      if (!canSubmit) {
        input.disabled = true;
        input.classList.add('bg-slate-100', 'cursor-not-allowed', 'text-slate-600');
      }
    });
  }

  // Helper to lock reset/submit buttons on self-contained exercises
  const lockSelfContainedControls = () => {
    card.querySelectorAll('input, select, textarea').forEach(el => {
      el.disabled = true;
      el.classList.add('bg-slate-100', 'cursor-not-allowed', 'text-slate-600');
    });
    card.querySelectorAll(
      'button[onclick*="gradeHomework"], button[onclick*="checkHomework"], button[onclick*="resetHomework"]'
    ).forEach(btn => {
      btn.style.display = 'none';
    });
    const statusEl = card.querySelector('.hw-sc-status');
    if (statusEl) {
      statusEl.innerHTML = `<span class="text-amber-700 font-semibold">⚠️ Ați atins numărul maxim de încercări. Răspunsurile sunt în mod doar-citire.</span>`;
    }
  };

  // Inject & execute scoped JS (with runtime placeholder substitution for self-contained shims)
  if (exercise.scoped_js && exercise.scoped_js.trim() !== '') {
    let hydratedJs = exercise.scoped_js;

    if (selfContained) {
      const effectiveMaxAttempts = maxAttempts > 0 ? maxAttempts : 999999;
      hydratedJs = hydratedJs
        .replace(/\{\{ALLOW_RETAKES\}\}/g, allowRetakes ? 'true' : 'false')
        .replace(/\{\{REVEAL_ON_EXHAUSTED\}\}/g, revealOnExhausted ? 'true' : 'false')
        .replace(/\{\{ATTEMPTS_USED\}\}/g, String(effectiveAttemptCount))
        .replace(/\{\{MAX_ATTEMPTS\}\}/g, String(effectiveMaxAttempts));

      // Record self-contained attempts locally so page reloads honor attempt limits & restore score
      window.__platformRecordAttempt = (newAttemptsUsed) => {
        const answers = {};
        card.querySelectorAll('input, select, textarea').forEach(input => {
          const key = input.name || input.dataset.questionKey || input.id;
          if (key) answers[key] = input.value.trim();
        });
        const scoreEl = card.querySelector('#total-score-val');
        const scoreText = scoreEl ? scoreEl.textContent.trim() : null;

        saveLocalAttempt(profile.id, exercise.id, {
          attemptsUsed: newAttemptsUsed,
          scoreText,
          answers,
          updatedAt: new Date().toISOString()
        });

        const reachedLimit = !allowRetakes || (maxAttempts > 0 && newAttemptsUsed >= maxAttempts);
        if (reachedLimit) {
          lockSelfContainedControls();
        }
      };
    }

    executeScopedScript(hydratedJs, {
      scopeId: `homework-${exercise.id}`
    });

    // If self-contained exercise is already exhausted on reload, lock controls and keep solutions shown if allowed
    if (selfContained && !canSubmit) {
      if (revealOnExhausted && typeof globalThis.gradeHomework === 'function') {
        try {
          globalThis.gradeHomework();
        } catch (err) {
          console.warn('Could not display exhausted self-contained review:', err);
        }
      }
      lockSelfContainedControls();
    }
  }

  // Server-side Submit Handler
  const submitBtn = card.querySelector('.btn-submit-hw');
  const alertEl = card.querySelector('.hw-result-alert');

  if (submitBtn && !selfContained) {
    submitBtn.addEventListener('click', async () => {
      const answers = {};
      const inputs = card.querySelectorAll('input, select, textarea');
      inputs.forEach(input => {
        const key = input.name || input.dataset.questionKey || input.id;
        if (key) {
          answers[key] = input.value.trim();
        }
      });

      submitBtn.disabled = true;
      submitBtn.innerHTML = `<span>Se evaluează pe server...</span>`;

      try {
        const { data, error } = await supabase.rpc('submit_exercise_attempt', {
          p_exercise_id: exercise.id,
          p_answers: answers
        });

        if (error) throw error;

        alertEl.classList.remove('hidden', 'bg-red-50', 'text-red-900', 'border-red-200');
        alertEl.className = "hw-result-alert mt-4 p-4 rounded-xl text-sm font-semibold border bg-emerald-50 text-emerald-950 border-emerald-300";
        alertEl.innerHTML = `
          <div class="flex items-center justify-between">
            <span class="text-base font-black">Tema a fost trimisă și notată!</span>
            <span class="text-sm bg-emerald-200 text-emerald-900 px-3 py-1 rounded-lg">Punctaj: ${data.score} / ${data.max_score} p.</span>
          </div>
          <p class="text-xs text-emerald-800 font-normal mt-1">Încercarea #${data.attempt_number} a fost salvată în sistem pentru evaluarea profesorului.</p>
        `;

        const retakesAllowed = data.allow_retakes === true;
        const reachedLimit = data.max_attempts > 0 && data.attempt_number >= data.max_attempts;

        if (!retakesAllowed || reachedLimit) {
          submitBtn.classList.add('hidden');
          inputs.forEach(input => {
            input.disabled = true;
            input.classList.add('bg-slate-100', 'cursor-not-allowed', 'text-slate-600');
          });
        } else {
          submitBtn.disabled = false;
          submitBtn.innerHTML = `<span>Reîncearcă Exercițiul (Încercarea ${data.attempt_number + 1})</span>`;
        }

      } catch (err) {
        alertEl.className = "hw-result-alert mt-4 p-4 rounded-xl text-sm font-semibold border bg-red-50 text-red-900 border-red-300";
        alertEl.textContent = `Eroare: ${err.message}`;
        alertEl.classList.remove('hidden');
        submitBtn.disabled = false;
        submitBtn.innerHTML = `<span>Trimite din nou</span>`;
      }
    });
  }

  return card;
}
