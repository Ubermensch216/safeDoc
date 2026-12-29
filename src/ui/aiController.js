// AI 상태 표시 및 백그라운드 탐지 패스 제어 (계획 C-7)

import { ensureReviewStates } from '../core/reviewState.js';
import { getBackend } from '../ai/backend.js';
import {
  runAiDetection, createAiStats, estimateChunks, describeIncomplete, describeUncovered, DEFAULT_MAX_CHUNKS,
} from '../ai/aiDetect.js';
import { AiRunLifecycle } from '../ai/lifecycle.js';
import { $, toast, showError, announce, setWorkflowStep } from './dom.js';

export class AiController {
  constructor({ session, getSettings, onSyncReview, onSchedulePreview, onRenderPreviewNow, onReadOnlyChange, onAiGapsChange }) {
    this.session = session;
    this.getSettings = getSettings;
    this.onSyncReview = onSyncReview;
    this.onSchedulePreview = onSchedulePreview;
    this.onRenderPreviewNow = onRenderPreviewNow;
    this.onReadOnlyChange = onReadOnlyChange || (() => {});
    // AI가 검사하지 못한 범위를 검토 화면에 넘긴다 (사용자가 직접 점검하도록 표시)
    this.onAiGapsChange = onAiGapsChange || (() => {});

    this.lifecycle = new AiRunLifecycle();
    this.stats = null;
    this.availability = { available: false, reason: 'unknown' };
    // AI 탐지 진행 중 여부. 이 동안에도 사람은 검토를 계속할 수 있다.
    this.phaseActive = false;
    this.refreshSeq = 0;
    this.refreshing = null;
  }

  // AI 탐지 시작: 검토 단계 위에 진행 표시를 띄운다. 화면은 잠그지 않는다.
  #enterPhase() {
    this.phaseActive = true;
    const screen = $('#screen-review');
    screen.classList.add('ai-running');
    const statusBox = $('#ai-status');
    statusBox.hidden = false;
    statusBox.setAttribute('aria-busy', 'true');
    $('#ai-progress').style.width = '0%';
    $('#ai-status-text').textContent = 'AI 엔진 확인 중…';
    if (screen.classList.contains('active')) setWorkflowStep('ai');
  }

  // AI 탐지 종료: 진행 표시를 거둔다. 끝까지 수행되지 않았는지(skipped)는 배지·처리 기록에 남는다.
  #exitPhase({ skipped }) { // eslint-disable-line no-unused-vars
    if (!this.phaseActive) return;
    this.phaseActive = false;
    const screen = $('#screen-review');
    screen.classList.remove('ai-running');
    const statusBox = $('#ai-status');
    statusBox.hidden = true;
    statusBox.setAttribute('aria-busy', 'false');
    if (screen.classList.contains('active')) {
      setWorkflowStep('review');
      const title = $('#page-title');
      if (title) title.textContent = '개인정보 검토';
    }
  }

  resetStats() {
    this.stats = null;
  }

  isRunning() {
    return !$('#ai-status').hidden;
  }

  setBadge(state, text) {
    const badge = $('#ai-badge');
    if (badge) badge.className = `security-state ${state}`;
    const badgeText = $('#ai-badge-text');
    if (badgeText) badgeText.textContent = text;
    const settingsState = $('#settings-ai-state');
    if (settingsState) settingsState.textContent = text;
    const summary = $('.ai-connection-summary');
    if (summary) summary.dataset.state = state;
  }

  // 내장 AI는 준비에 시간이 걸려 확인이 겹칠 수 있다. 마지막 확인만 화면에 반영하고,
  // 앞선 확인을 기다리던 쪽도 마지막 결과를 받는다.
  refreshAvailability() {
    this.refreshSeq += 1;
    this.refreshing = this.#refresh(this.refreshSeq);
    return this.refreshing;
  }

  async #refresh(seq) {
    const settings = this.getSettings();
    const backend = getBackend(settings.backend);
    // https로 열린 경우(GitHub Pages 등)에는 로컬 엔진(Ollama)에 접근할 수 없다. 크롬 내장 AI는 된다.
    if (backend.needsLocalHttp && location.protocol === 'https:') {
      this.availability = { available: false, reason: 'protocol', message: '웹에서 열람 중이라 로컬 AI를 사용할 수 없습니다.' };
      this.setBadge('off', 'AI 사용 불가 (웹 열람)');
      return;
    }
    if (!settings.enabled) {
      this.availability = { available: false, reason: 'disabled' };
      this.setBadge('off', 'AI 사용 안 함');
      return;
    }

    this.setBadge('busy', 'AI 확인 중…');
    const isStale = () => seq !== this.refreshSeq;
    const availability = await backend.checkAvailability(settings, {
      isStale,
      onLoading: () => {
        if (isStale()) return;
        this.setBadge('busy', 'AI 준비 중…');
        if (this.phaseActive) $('#ai-status-text').textContent = 'AI를 준비하고 있습니다. 1분쯤 걸릴 수 있습니다.';
      },
    });
    if (isStale()) { await this.refreshing; return; }
    this.availability = availability;
    if (this.availability.available) this.setBadge('on', `AI 준비됨 · ${backend.label(settings)}`);
    else if (this.availability.reason === 'model') this.setBadge('off', '모델 없음');
    else this.setBadge('off', 'AI 엔진 꺼짐');
  }

  async stop({ wait = false } = {}) {
    const stopped = this.lifecycle.stop({ wait });
    this.#exitPhase({ skipped: true });
    if (!wait) return null;
    const stats = await stopped;
    if (stats) {
      this.stats = stats;
      // 중단하면 그 뒤 구간은 AI가 검사하지 않았다. 검토 화면에 표시한다.
      this.onAiGapsChange(stats.uncoveredRanges || []);
    }
    return stats;
  }

  startPass() {
    const settings = this.getSettings();
    if (!settings.enabled) {
      // AI를 쓰지 않으면 3단계를 건너뛰고 바로 검토를 시작한다
      if ($('#screen-review').classList.contains('active')) setWorkflowStep('review');
      return Promise.resolve(null);
    }
    const parsed = this.session.parsed;
    const candidates = this.session.candidates;
    if (!parsed) return Promise.resolve(null);

    const run = this.lifecycle.begin();
    this.#enterPhase();
    const initialStats = createAiStats(parsed.text, {
      model: getBackend(settings.backend).modelId(settings),
      maxChunks: DEFAULT_MAX_CHUNKS,
    });
    const promise = this.#performPass(run, parsed, candidates, initialStats);
    return this.lifecycle.attachPromise(run, promise);
  }

  async #performPass(run, parsed, candidates, initialStats) {
    const settings = this.getSettings();
    const controller = new AbortController();
    this.lifecycle.attachController(run, controller);
    // 준비를 기다리는 중에도 중단할 수 있어야 한다
    await Promise.race([
      this.refreshAvailability(),
      new Promise((resolve) => { controller.signal.addEventListener('abort', resolve, { once: true }); }),
    ]);
    if (!this.lifecycle.isCurrent(run)) {
      const { length } = parsed.text;
      return {
        ...initialStats,
        stopReason: 'aborted',
        uncoveredRanges: [{ start: 0, end: length, reason: 'aborted' }],
        uncoveredChars: length,
      };
    }
    if (!this.availability.available) {
      if (this.availability.reason && this.availability.reason !== 'disabled') {
        toast(`${this.availability.message || 'AI 탐지를 사용할 수 없습니다.'} 규칙 기반 결과만 표시합니다.`);
      }
      this.lifecycle.clear(run);
      this.#exitPhase({ skipped: true });
      return null;
    }

    const chunkCount = estimateChunks(parsed.text);
    if (chunkCount > DEFAULT_MAX_CHUNKS) {
      const minutes = Math.ceil((chunkCount * 6) / 60);
      const ok = window.confirm(
        `문서가 커서 AI 탐지에 약 ${minutes}분 이상 걸립니다 (${chunkCount}개 구간).\n`
        + `앞쪽 ${DEFAULT_MAX_CHUNKS}개 구간만 검사합니다.\n\n계속하시겠습니까?`,
      );
      if (!ok) {
        this.lifecycle.clear(run);
        this.#exitPhase({ skipped: true });
        return null;
      }
    }

    this.setBadge('busy', 'AI 탐지 중…');
    this.#updateProgress(0, Math.min(chunkCount, DEFAULT_MAX_CHUNKS), 0);

    try {
      const backend = getBackend(settings.backend);
      const completedStats = await runAiDetection(parsed, candidates, {
        endpoint: settings.endpoint,
        model: backend.modelId(settings),
        backend,
        signal: controller.signal,
        onChunkMerged: ({ index, total, added, reopened = [], stats }) => {
          if (!this.lifecycle.isCurrent(run) || this.session.parsed !== parsed) return;
          this.#updateProgress(index + 1, total, stats.addedCount);
          ensureReviewStates(added);
          this.onSyncReview();
          this.onSchedulePreview(parsed.text, candidates);

          // 사람이 이미 판단한 후보의 범위를 AI가 넓혔으면 다시 물어야 한다
          if (reopened.length > 0) {
            toast(`AI가 범위를 넓힌 후보 ${reopened.length}건을 다시 미확인으로 돌렸습니다. 넓어진 범위로 다시 판단해 주십시오.`);
          }
          // 검토를 마쳤다고 체크한 뒤에 새 후보가 나타나면 확인을 다시 받는다
          if ((added.length > 0 || reopened.length > 0) && $('#final-confirm').checked) {
            $('#final-confirm').checked = false;
            $('#btn-execute').disabled = true;
            toast(`AI가 개인정보 후보 ${added.length + reopened.length}건을 새로 찾거나 넓혔습니다. 다시 확인해 주십시오.`);
          }
        },
      });
      if (this.lifecycle.isCurrent(run) && this.session.parsed === parsed) {
        this.stats = completedStats;
      }
      return completedStats;
    } catch (err) {
      if (this.lifecycle.isCurrent(run)) showError(err);
      return initialStats;
    } finally {
      if (this.lifecycle.isCurrent(run) && this.session.parsed === parsed) {
        // 3단계 종료 → 4단계(개인정보 검토) 활성화. AI가 끝까지 끝나지 못했으면 3단계를 '–'로 표시한다.
        this.#exitPhase({ skipped: !this.stats?.completed });
        // AI가 검사하지 못한 범위를 본문에 표시한다 (아래 다시 그리기에 반영된다)
        this.onAiGapsChange(this.stats?.uncoveredRanges || []);
        this.onRenderPreviewNow(parsed.text, candidates);
        // AI 완료 시점에만 한 번 재정렬한다 (청크마다 재정렬하면 카드가 계속 움직임)
        this.onSyncReview({ resort: true });
        this.#finishPass();
        this.lifecycle.clear(run);
      }
    }
  }

  #finishPass() {
    if (!this.stats) { this.setBadge('off', 'AI 사용 안 함'); return; }
    if (this.stats.completed) {
      this.setBadge('on', `AI 완료 · ${this.stats.addedCount}건 추가`);
      if (this.stats.addedCount > 0) {
        toast(`AI가 규칙이 놓친 개인정보 ${this.stats.addedCount}건을 추가로 찾았습니다.`);
      }
      announce(`AI 탐지 완료. ${this.stats.addedCount}건을 추가로 찾았습니다. 후보 총 ${this.session.candidates.length}건. 이제 개인정보 검토를 시작할 수 있습니다.`);
    } else if (this.stats.stopReason === 'aborted') {
      this.setBadge('off', 'AI 중단됨');
      announce('AI 탐지를 중단했습니다.');
    } else {
      this.setBadge('off', 'AI 미완료');
      const gaps = describeUncovered(this.stats);
      toast(`AI 탐지가 끝까지 완료되지 않았습니다. ${describeIncomplete(this.stats)}.`
        + (gaps ? ` ${gaps}을 문서에 빗금으로 표시했으니 직접 확인해 주십시오.` : ' 결과에 기록됩니다.'), true);
      announce('AI 탐지가 완료되지 않았습니다.');
    }
  }

  #updateProgress(done, total, added) {
    const pct = total > 0 ? (done / total) * 100 : 0;
    $('#ai-progress').style.width = `${pct}%`;
    $('#ai-progressbar').setAttribute('aria-valuenow', String(Math.round(pct)));
    $('#ai-status-text').textContent = `추가 탐지 ${done}/${total} · ${added}건 발견`;
  }
}
