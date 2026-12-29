// 설정·관리 제어
// - 오른쪽 위 톱니바퀴 팝업: AI 엔진, 기본값 복원
// - 관리 화면: 처리 정책, 사용자 정의 규칙 (원본 복원은 restoreController가 담당)

import { PII_TYPES, ACTION_LABELS } from '../detect/types.js';
import { DEFAULT_ENDPOINT, DEFAULT_MODEL } from '../ai/ollamaClient.js';
import { getBackend, selectableBackends } from '../ai/backend.js';
import { previewReplacement } from '../core/deidentify.js';
import { $, $$, toast, escapeHtml } from './dom.js';
import {
  defaultAiSettings,
  saveStoredPolicies,
  saveStoredPolicy,
  loadStoredAiSettings,
  saveStoredAiSettings,
  clearStoredSettings,
  loadStoredRules,
  saveStoredRules,
  loadStoredLists,
  saveStoredLists,
} from './storage.js';
import { buildOrgSettings, parseOrgSettings, normalizeList } from '../core/orgLists.js';
import { downloadBlob } from '../core/fileManager.js';

// 처리방식의 결과를 미리 보여 주기 위한 가상 값
const POLICY_SAMPLES = {
  PERSON_NAME: '홍길동',
  RRN: '900101-1234567',
  FOREIGNER_NO: '900101-5234567',
  PHONE_MOBILE: '010-1234-5678',
  PHONE_LANDLINE: '02-123-4567',
  EMAIL: 'hong@example.com',
  ADDRESS: '서울시 중구 세종대로 110',
  ACCOUNT_NO: '123-456-789012',
  CARD_NO: '1234-5678-9012-3456',
  PASSPORT_NO: 'M12345678',
  BUSINESS_NO: '123-45-67890',
  VEHICLE_NO: '12가 3456',
  IP_ADDRESS: '192.168.0.1',
  BIRTH_DATE: '1990-01-01',
  CUSTOM: 'EMP-000123',
};

function policyExampleHtml(code, action) {
  const sample = POLICY_SAMPLES[code] || '예시 값';
  return `${escapeHtml(sample)} → <b>${escapeHtml(previewReplacement(code, action, sample))}</b>`;
}

export function createSettingsController({ session, onPoliciesChanged, onAiSettingsChanged }) {
  let aiSettings = loadStoredAiSettings();
  // 사용자 정의 탐지 규칙 — 이 PC에 저장된다 (보고서 P1: 매번 다시 입력하지 않게)
  let userRules = loadStoredRules();
  let lists = loadStoredLists();

  const linesOf = (el) => normalizeList(el.value.split(/\r?\n/));
  function syncListInputs() {
    $('#allow-list').value = lists.allowList.join('\n');
    $('#deny-list').value = lists.denyList.join('\n');
  }

  function syncAiInputs() {
    $('#ai-enabled').checked = aiSettings.enabled;
    $('#ai-backend').value = aiSettings.backend || 'ollama';
    $('#ai-endpoint').value = aiSettings.endpoint;
    $('#ai-model').value = aiSettings.model;
    syncAdvancedVisibility();
  }

  // 엔진 주소·모델 이름은 내장 AI에서는 쓰지 않는다
  function syncAdvancedVisibility() {
    $('.advanced-settings').hidden = aiSettings.backend === 'embedded';
  }

  function renderPolicyList() {
    $('#policy-list').innerHTML = Object.entries(PII_TYPES).map(([code, def]) => `
<div class="policy-item">
  <span class="policy-name">${escapeHtml(def.label)}</span>
  <select data-type="${code}" aria-label="${escapeHtml(def.label)} 기본 처리방식">
    ${Object.entries(ACTION_LABELS).map(([a, label]) =>
      `<option value="${a}"${session.typePolicies[code] === a ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('')}
  </select>
  <span class="policy-example" data-example="${code}">${policyExampleHtml(code, session.typePolicies[code])}</span>
</div>`).join('');
  }

  function renderRuleList() {
    $('#rule-list').innerHTML = userRules
      .map((r, i) => `<li><strong>${escapeHtml(r.name)}</strong> <code>${escapeHtml(r.pattern)}</code>`
        + `<span class="sp"></span><button class="btn tiny rule-delete" data-index="${i}">삭제</button></li>`)
      .join('');
  }

  function bindNavigation() {
    $$('.settings-nav-btn').forEach((button) => {
      button.addEventListener('click', () => {
        $$('.settings-nav-btn').forEach((item) => {
          item.classList.toggle('active', item === button);
          if (item === button) item.setAttribute('aria-current', 'true');
          else item.removeAttribute('aria-current');
        });
        $$('.settings-panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.settingsPanel === button.dataset.settings));
        const activePanel = $(`[data-settings-panel="${button.dataset.settings}"]`);
        const heading = activePanel?.querySelector('h3');
        if (heading) {
          heading.tabIndex = -1;
          heading.focus();
        }
      });
    });
  }

  // 톱니바퀴 버튼으로 여닫는 팝업. 바깥 클릭·Esc·포커스 이탈로 닫힌다.
  function setPopoverOpen(open, { restoreFocus = false } = {}) {
    const button = $('#btn-settings');
    const popover = $('#settings-popover');
    if (popover.hidden === !open) return;
    popover.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) popover.querySelector('button, input')?.focus();
    else if (restoreFocus) button.focus();
  }

  function bindPopover() {
    const popover = $('#settings-popover');
    $('#btn-settings').addEventListener('click', () => setPopoverOpen(popover.hidden));
    document.addEventListener('mousedown', (e) => {
      if (!popover.hidden && !e.target.closest('.top-actions')) setPopoverOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || popover.hidden) return;
      e.preventDefault();
      setPopoverOpen(false, { restoreFocus: true });
    });
    popover.addEventListener('focusout', (e) => {
      if (e.relatedTarget && !e.relatedTarget.closest('.top-actions')) setPopoverOpen(false);
    });
  }

  function bind() {
    syncAiInputs();
    renderPolicyList();
    renderRuleList();
    syncListInputs();

    $('#btn-save-lists').addEventListener('click', () => {
      lists = { allowList: linesOf($('#allow-list')), denyList: linesOf($('#deny-list')) };
      saveStoredLists(lists);
      syncListInputs();
      toast(`허용 ${lists.allowList.length}개 · 거부 ${lists.denyList.length}개를 저장했습니다. 다음 분석부터 적용됩니다.`);
    });

    $('#btn-export-org').addEventListener('click', () => {
      const data = buildOrgSettings({ rules: userRules, ...lists, policies: session.typePolicies });
      downloadBlob(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'safeDoc_공용설정.json');
    });

    $('#org-import-input').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      let parsed;
      try {
        parsed = parseOrgSettings(await file.text(), { validActions: ACTION_LABELS, validTypes: PII_TYPES });
      } catch (err) {
        toast(err.message, true);
        return;
      }
      const summary = `규칙 ${parsed.rules.length}개, 허용 ${parsed.allowList.length}개, 거부 ${parsed.denyList.length}개, 처리 정책 ${Object.keys(parsed.policies).length}개`;
      if (!window.confirm(`공용 설정을 가져옵니다: ${summary}.\n지금 이 PC의 규칙·목록은 가져온 내용으로 바뀝니다. 계속하시겠습니까?`)) return;
      userRules = parsed.rules;
      lists = { allowList: parsed.allowList, denyList: parsed.denyList };
      Object.assign(session.typePolicies, parsed.policies);
      saveStoredRules(userRules);
      saveStoredLists(lists);
      saveStoredPolicies(session.typePolicies);
      renderRuleList();
      renderPolicyList();
      syncListInputs();
      onPoliciesChanged();
      toast(parsed.rejected.length
        ? `가져왔습니다. 잘못된 규칙 ${parsed.rejected.length}개(${parsed.rejected.join(', ')})는 건너뛰었습니다.`
        : `공용 설정을 가져왔습니다 (${summary}).`, parsed.rejected.length > 0);
    });
    bindNavigation();
    bindPopover();

    $('#policy-list').addEventListener('change', (e) => {
      const type = e.target.dataset.type;
      if (!type) return;
      session.typePolicies[type] = e.target.value;
      $(`[data-example="${type}"]`).innerHTML = policyExampleHtml(type, e.target.value);
      // 목적 프리셋이 바꿔 놓은 정책까지 저장하지 않도록, 바꾼 유형 하나만 저장값에 반영한다
      saveStoredPolicy(type, e.target.value);
      onPoliciesChanged();
    });

    $('#ai-backend').innerHTML = selectableBackends()
      .map(([k, label]) => `<option value="${k}">${escapeHtml(label)}</option>`).join('');
    $('#ai-backend').value = aiSettings.backend || 'ollama';
    $('#ai-backend').addEventListener('change', (e) => {
      aiSettings.backend = e.target.value;
      syncAdvancedVisibility();
      saveStoredAiSettings(aiSettings);
      onAiSettingsChanged();
    });
    $('#ai-enabled').addEventListener('change', (e) => {
      aiSettings.enabled = e.target.checked;
      saveStoredAiSettings(aiSettings);
      onAiSettingsChanged();
    });
    $('#ai-endpoint').addEventListener('change', (e) => {
      aiSettings.endpoint = e.target.value.trim() || DEFAULT_ENDPOINT;
      $('#ai-endpoint').value = aiSettings.endpoint;
      saveStoredAiSettings(aiSettings);
    });
    $('#ai-model').addEventListener('change', (e) => {
      aiSettings.model = e.target.value.trim() || DEFAULT_MODEL;
      $('#ai-model').value = aiSettings.model;
      saveStoredAiSettings(aiSettings);
    });

    $('#btn-ai-test').addEventListener('click', async () => {
      const out = $('#ai-test-result');
      out.className = 'test-result';
      out.textContent = '확인 중…';
      const result = await getBackend(aiSettings.backend).checkAvailability(aiSettings, {
        onLoading: () => { out.textContent = 'AI를 준비하고 있습니다. 1분쯤 걸릴 수 있습니다.'; },
      });
      if (result.models?.length) {
        $('#ai-model-list').innerHTML = result.models.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');
      }
      if (result.available) {
        out.className = 'test-result ok';
        out.textContent = {
          chrome: '사용 가능 — 크롬 내장 AI',
          embedded: `사용 가능 — 내장 AI · ${result.model}`,
        }[aiSettings.backend] || `연결됨 — Ollama ${result.version} · ${aiSettings.model}`;
      } else {
        out.className = 'test-result bad';
        out.textContent = result.message || '연결할 수 없습니다.';
      }
      onAiSettingsChanged();
    });

    $('#btn-add-rule').addEventListener('click', () => {
      const name = $('#rule-name').value.trim();
      const pattern = $('#rule-pattern').value.trim();
      if (!name || !pattern) {
        toast('규칙 이름과 정규표현식을 입력하십시오.', true);
        return;
      }
      try {
        new RegExp(pattern, 'g');
      } catch {
        toast('올바르지 않은 정규표현식입니다.', true);
        return;
      }
      userRules.push({ name, pattern, type: 'CUSTOM' });
      saveStoredRules(userRules);
      renderRuleList();
      $('#rule-name').value = '';
      $('#rule-pattern').value = '';
      toast('규칙을 추가했습니다. 다음 분석부터 적용됩니다.');
    });

    $('#rule-list').addEventListener('click', (e) => {
      if (!e.target.classList.contains('rule-delete')) return;
      userRules.splice(Number(e.target.dataset.index), 1);
      saveStoredRules(userRules);
      renderRuleList();
    });

    // 설정 초기화 (FR-804)
    $('#btn-reset-settings').addEventListener('click', () => {
      if (!window.confirm('처리 정책, AI 연결 설정, 사용자 규칙, 허용·거부 목록을 모두 기본값으로 되돌립니다.\n계속하시겠습니까?')) return;
      clearStoredSettings();
      session.typePolicies = session.defaultPolicies();
      aiSettings = defaultAiSettings();
      userRules = [];
      lists = { allowList: [], denyList: [] };
      syncListInputs();
      syncAiInputs();
      renderPolicyList();
      renderRuleList();
      onPoliciesChanged();
      onAiSettingsChanged();
      setPopoverOpen(false, { restoreFocus: true });
      toast('설정을 초기 상태로 되돌렸습니다.');
    });
  }

  return {
    bind,
    getAiSettings: () => aiSettings,
    getUserRules: () => userRules,
    getLists: () => lists,
    closePopover: () => setPopoverOpen(false),
  };
}
