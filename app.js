'use strict';

// ════════════════════════════════════════════
//  설정
// ════════════════════════════════════════════
const DB_NAME = 'gonghak-note-v1';
const DB_VERSION = 3;           // 스키마를 바꾸면 올리고 openDb()의 업그레이드에서 기존 데이터를 보존할 것
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const NOTE_SAVE_DELAY = 250;
const SEARCH_DELAY = 120;

// 확장자 → 파일 종류. 업로드 허용 목록도 이것으로 정해집니다.
const FILE_KINDS = {
  pdf: 'pdf', ppt: 'document', pptx: 'document',
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', heic: 'image',
  mp3: 'audio', m4a: 'audio', wav: 'audio', aac: 'audio', ogg: 'audio', webm: 'audio',
  mp4: 'video', txt: 'text', md: 'text',
};

const CHECKS = [
  '핵심 개념을 내 말로 설명할 수 있다',
  '공식의 기호, 단위, 적용 조건을 확인했다',
  '예제의 풀이 과정을 스스로 따라 풀었다',
  '불명확한 필기·설명을 원본과 대조했다',
  '남은 질문을 질문 노트에 적었다',
];

const NOTE_TEMPLATE = '## 핵심 개념\n\n## 공식 · 기호 · 단위\n\n## 적용 조건과 가정\n\n## 예제 풀이\n\n## 자료 근거 (파일명 · 페이지/시간)\n\n## 내 해석\n\n## 추가 확인할 내용\n';

function initialState() {
  return {
    courses: ['구조역학', '건축시공', '건축재료'],
    lessons: [{
      id: 'sample-beam', course: '구조역학', name: '보의 반력과 평형조건', date: today(), demo: true,
      notes: '[체험용 예시 노트 — 업로드 자료의 분석 결과가 아닙니다]\n\n오늘의 학습 목표\n• 자유물체도를 그리고 지점 반력을 표시하기\n• 하중의 방향과 단위를 확인하기\n• 평형조건을 적용하기 전 문제의 가정 확인하기\n\n직접 확인할 내용\n• 이 예제의 지점은 핀인가, 롤러인가?\n• 적용한 평형식의 부호 기준은 무엇인가?\n\n새 수업을 만들고 실제 자료와 자신의 설명을 넣어 보세요.',
      questions: [], checks: [], created: Date.now(),
    }],
  };
}

// ════════════════════════════════════════════
//  작은 도구들
// ════════════════════════════════════════════
const $ = sel => document.querySelector(sel);
const uid = () => crypto.randomUUID();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const formatSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// html`...` : 끼워 넣는 값은 자동으로 이스케이프합니다. 배열은 이어 붙이고, 다른 html`` 결과는 그대로 둡니다.
class Html { constructor(s) { this.s = s } toString() { return this.s } }
const show = v => v == null || v === false ? '' : Array.isArray(v) ? v.map(show).join('') : v instanceof Html ? v.s : esc(v);
const html = (strings, ...values) => new Html(strings.reduce((out, s, i) => out + s + (i < values.length ? show(values[i]) : ''), ''));

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.style.display = 'block';
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.style.display = 'none' }, 3500);
}

function info(title, body) {
  $('#info-title').textContent = title;
  $('#info-content').innerHTML = body;
  $('#info-dialog').showModal();
}

function download(data, name, type = 'text/markdown;charset=utf-8') {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// 화면에 붙인 파일 주소는 다른 화면으로 넘어갈 때 한꺼번에 해제합니다.
let objectUrls = [];
function urlFor(blob) { const url = URL.createObjectURL(blob); objectUrls.push(url); return url }
function releaseUrls() { objectUrls.forEach(URL.revokeObjectURL); objectUrls = [] }

// ════════════════════════════════════════════
//  저장소 (IndexedDB)
//   meta  : 'state' → { courses, lessons }
//   files : { id, lessonId, name, size, ext, kind, blob, created }  (lessonId 인덱스)
//   chunks: { key(자동), recId, lessonId, mime, ext, started, blob }  (recId 인덱스, 녹음 중 임시 조각)
// ════════════════════════════════════════════
let db;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      const files = d.objectStoreNames.contains('files') ? req.transaction.objectStore('files') : d.createObjectStore('files', { keyPath: 'id' });
      if (!files.indexNames.contains('lessonId')) files.createIndex('lessonId', 'lessonId');
      // v3: 녹음 중인 조각을 잠시 보관하는 곳. 녹음을 멈추면 하나의 파일로 합쳐서 files로 옮겨요.
      if (!d.objectStoreNames.contains('chunks')) d.createObjectStore('chunks', { keyPath: 'key', autoIncrement: true }).createIndex('recId', 'recId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const result = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error) });

function write(store, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    try { fn(tx.objectStore(store)) } catch (e) { reject(e); return }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || Error('저장이 중단됐어요.'));
  });
}

// 파일 원본(blob)을 읽지 않도록 개수·키는 인덱스로만 가져옵니다.
const fileIndex = () => db.transaction('files').objectStore('files').index('lessonId');
const countFiles = lessonId => result(fileIndex().count(lessonId));
const listFiles = lessonId => result(fileIndex().getAll(lessonId));

function countAllFiles() {
  return new Promise((resolve, reject) => {
    const counts = new Map();
    const req = fileIndex().openKeyCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return resolve(counts);
      counts.set(cursor.key, (counts.get(cursor.key) || 0) + 1);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

async function deleteLessonFiles(lessonId) {
  const keys = await result(fileIndex().getAllKeys(lessonId));
  await write('files', s => keys.forEach(k => s.delete(k)));
}

const loadState = () => result(db.transaction('meta').objectStore('meta').get('state'));
const persist = () => write('meta', s => s.put(state, 'state'));

async function save() {
  try { await persist(); return true }
  catch { toast('저장하지 못했어요. 저장 공간과 브라우저 설정을 확인해 주세요.'); return false }
}

// ════════════════════════════════════════════
//  화면 상태
// ════════════════════════════════════════════
let state;
const ui = { filter: 'all', selected: null, tab: 'materials', editing: null };
const currentLesson = () => state.lessons.find(l => l.id === ui.selected);

// ════════════════════════════════════════════
//  수업 목록
// ════════════════════════════════════════════
const cardIcon = course => course.includes('역학') ? '⌁' : course.includes('재료') ? '▧' : '▤';

function cardHTML(l, fileCount) {
  const review = l.checks.length === CHECKS.length ? '복습 완료 ✓' : `복습 ${l.checks.length}/${CHECKS.length}`;
  return html`
    <button class="lesson-card ${ui.selected === l.id ? 'current' : ''}" data-lesson="${l.id}">
      <div class="card-top">
        <span class="card-icon">${cardIcon(l.course)}</span>
        <span class="badge ${l.demo ? 'demo' : ''}">${l.demo ? '체험용 예시' : l.course}</span>
      </div>
      <h3>${l.name}</h3>
      <span class="card-date">${l.date.replaceAll('-', '. ')} · ${l.course}</span>
      <div class="card-bottom"><span>자료 ${fileCount}개 · 질문 ${l.questions.length}개</span><span>${review} ↗</span></div>
    </button>`;
}

async function renderList() {
  const counts = await countAllFiles();
  const { filter } = ui;
  const query = $('#search').value.trim().toLowerCase();
  const lessons = state.lessons.filter(l =>
    (filter === 'all' || l.course === filter) &&
    (!query || (l.name + ' ' + l.course).toLowerCase().includes(query)));

  $('#total').textContent = state.lessons.length;
  $('[data-view="all"]').classList.toggle('active', filter === 'all');
  $('#courses').innerHTML = html`${state.courses.map(c => html`
    <button class="nav ${filter === c ? 'active' : ''}" data-course="${c}">
      <span class="course-dot"></span><span>${c}</span><b>${state.lessons.filter(l => l.course === c).length}</b>
    </button>`)}`;
  $('#breadcrumb').textContent = filter === 'all' ? '전체 수업' : filter;
  $('#list-name').textContent = filter === 'all' ? '나의 수업' : filter;
  $('#lesson-count').textContent = lessons.length;

  const tail = query && !lessons.length
    ? html`<div class="no-results">검색 결과가 없어요.<p>다른 수업 이름이나 과목으로 검색해 보세요.</p></div>`
    : html`<button class="lesson-card add-card" data-add-lesson><strong>＋</strong><span>새로운 수업을 기록해요</span><small>자료 · 필기 · 녹음을 한곳에</small></button>`;
  $('#lesson-grid').innerHTML = html`${lessons.map(l => cardHTML(l, counts.get(l.id) || 0))}${tail}`;
}

// 카드 하나만 갱신합니다 (자료 수·질문 수·복습 진행이 바뀌었을 때).
async function updateCard(l) {
  const card = $('#lesson-grid').querySelector(`[data-lesson="${CSS.escape(l.id)}"]`);
  if (card) card.outerHTML = cardHTML(l, await countFiles(l.id));
}

// ════════════════════════════════════════════
//  수업 열기·닫기·만들기
// ════════════════════════════════════════════
async function openLesson(id) {
  await flushNote();
  ui.selected = id;
  ui.tab = 'materials';
  await renderList();
  await renderDetail();
  $('#lesson-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function closeLesson() {
  await flushNote();
  ui.selected = null;
  await renderDetail();
  await renderList();
}

function showLessonForm(id = null) {
  ui.editing = id;
  const l = state.lessons.find(x => x.id === id);
  $('#lesson-dialog-title').textContent = id ? '수업 수정' : '새 수업 만들기';
  $('#lesson-course').innerHTML = html`${state.courses.map(c => html`<option>${c}</option>`)}`;
  $('#lesson-course').value = l?.course || (ui.filter !== 'all' ? ui.filter : state.courses[0]);
  $('#lesson-name').value = l?.name || '';
  $('#lesson-date').value = l?.date || today();
  $('#lesson-dialog').showModal();
  $('#lesson-name').focus();
}

async function submitLessonForm(e) {
  e.preventDefault();
  const name = $('#lesson-name').value.trim();
  if (!name) return;
  const values = { name, course: $('#lesson-course').value, date: $('#lesson-date').value };
  const editing = ui.editing;
  let id = editing;
  if (editing) Object.assign(state.lessons.find(l => l.id === editing), values);
  else { id = uid(); state.lessons.unshift({ ...values, id, notes: '', questions: [], checks: [], created: Date.now() }) }
  if (!await save()) return;
  $('#lesson-dialog').close();
  ui.filter = 'all';
  $('#search').value = '';
  await openLesson(id);
  toast(editing ? '수업을 수정했어요.' : '새 수업을 만들었어요.');
}

async function submitCourseForm(e) {
  e.preventDefault();
  const name = $('#course-name').value.trim();
  if (!name) return;
  if (state.courses.includes(name)) { toast('이미 있는 과목이에요.'); return }
  state.courses.push(name);
  if (!await save()) return;
  $('#course-dialog').close();
  ui.filter = name;
  renderList();
}

// ════════════════════════════════════════════
//  수업 상세: 머리말과 탭을 그린 뒤 현재 탭만 그립니다
// ════════════════════════════════════════════
const TABS = { materials: renderMaterials, notes: renderNotes, questions: renderQuestions, review: renderReview };

async function renderDetail() {
  releaseUrls();
  const l = currentLesson();
  const section = $('#lesson-detail');
  section.hidden = !l;
  if (!l) return;

  $('#detail-course').textContent = l.course + (l.demo ? ' / 체험용 예시' : ' / MY CLASS');
  $('#detail-title').textContent = l.name;
  $('#detail-date').textContent = l.date + (l.demo ? ' · 실제 강의자료가 없는 체험 수업' : '');
  updateRecordingUI();
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === ui.tab)));
  $('#file-count').textContent = await countFiles(l.id);

  const panel = $('#panel');
  panel.onclick = panel.onchange = null;
  await TABS[ui.tab](l, panel);
}

// ── 자료 모아보기 ──
async function renderMaterials(l, panel) {
  const files = await listFiles(l.id);
  const byId = new Map(files.map(f => [f.id, f]));
  panel.innerHTML = html`
    <div class="dropzone" tabindex="0" role="button" aria-label="수업자료 업로드">
      <div class="upload-symbol">↥</div>
      <b>이 수업의 자료를 여기에 모아 주세요</b>
      <p>파일을 끌어 놓거나 클릭해서 선택하세요</p>
      <p>PDF · PPT · 필기 이미지 · 녹음 · TXT · MD / 파일당 최대 100MB</p>
    </div>
    <p class="tip">현재 브라우저에 원본이 저장돼요. PPT·HEIC는 원본 내려받기를 지원하며, 요약·정리한 파일도 함께 보관할 수 있어요.</p>
    <div>
      ${files.length ? files.map(f => html`
        <div class="file-row" data-file="${f.id}">
          <span class="file-icon">${f.ext.toUpperCase().slice(0, 5)}</span>
          <div class="file-info"><b>${f.name}</b><small>${formatSize(f.size)} · 원본 보관됨</small></div>
          ${f.kind === 'audio' ? html`<audio controls preload="metadata" aria-label="${f.name} 재생"></audio>` : ''}
          <button data-action="open">열기</button>
          <button data-action="download">↓ 받기</button>
          <button data-action="delete" aria-label="${f.name} 삭제">✕</button>
        </div>`)
      : html`<div class="empty-state">아직 담긴 자료가 없어요.<br>교수님 자료와 나의 필기를 함께 넣어 보세요.</div>`}
    </div>`;

  panel.querySelectorAll('[data-file] audio').forEach(a => { a.src = urlFor(byId.get(a.closest('[data-file]').dataset.file).blob) });

  const zone = panel.querySelector('.dropzone');
  const pick = () => $('#file-input').click();
  zone.onclick = pick;
  zone.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() } };
  zone.ondragover = e => { e.preventDefault(); zone.classList.add('dragover') };
  zone.ondragleave = () => zone.classList.remove('dragover');
  zone.ondrop = e => { e.preventDefault(); zone.classList.remove('dragover'); addFiles([...e.dataTransfer.files]) };

  panel.onclick = async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const f = byId.get(btn.closest('[data-file]').dataset.file);
    if (btn.dataset.action === 'open') return previewFile(f);
    if (btn.dataset.action === 'download') return download(f.blob, f.name);
    if (!confirm(`이 브라우저에서 “${f.name}” 파일을 삭제할까요?`)) return;
    await write('files', s => s.delete(f.id));
    await renderDetail();
    updateCard(l);
    toast('파일을 삭제했어요.');
  };
}

async function addFiles(incoming) {
  const lessonId = ui.selected;
  if (!currentLesson()) return;
  let saved = 0;
  for (const file of incoming) {
    const ext = file.name.split('.').pop().toLowerCase();
    const kind = FILE_KINDS[ext];
    if (!kind) { toast(file.name + ': 지원하는 파일 형식이 아니에요.'); continue }
    if (file.size > MAX_FILE_SIZE) { info('파일 크기 확인', html`<p>${file.name}은 100MB를 넘어요. 녹음을 나누거나 파일 크기를 줄여 주세요.</p>`); continue }
    try {
      await write('files', s => s.put({ id: uid(), lessonId, name: file.name, size: file.size, ext, kind, blob: file, created: Date.now() }));
      saved++;
    } catch {
      info('파일 저장 실패', '<p>브라우저 저장 공간이 부족하거나 저장이 허용되지 않았어요. 이 파일은 보관되지 않았어요.</p>');
      break;
    }
  }
  $('#file-input').value = '';
  // 저장하는 사이 다른 수업으로 옮겼을 수 있으니 원래 수업 기준으로 갱신합니다.
  if (ui.selected === lessonId) await renderDetail();
  const target = state.lessons.find(l => l.id === lessonId);
  if (target) await updateCard(target);
  if (saved) toast(saved + '개 파일을 이 브라우저에 보관했어요.');
}

async function previewFile(f) {
  const body = $('#preview-body');
  $('#preview-title').textContent = f.name;
  body.replaceChildren();
  const url = urlFor(f.blob);
  let el;
  if (f.kind === 'pdf') {
    el = Object.assign(document.createElement('iframe'), { src: url, title: f.name });
  } else if (f.kind === 'image' && f.ext !== 'heic') {
    el = Object.assign(document.createElement('img'), { src: url, alt: f.name });
  } else if (f.kind === 'audio' || f.kind === 'video') {
    el = Object.assign(document.createElement(f.ext === 'webm' || f.kind === 'video' ? 'video' : 'audio'), { controls: true, src: url });
    el.onerror = () => toast('이 브라우저에서 재생할 수 없어요. 원본을 내려받아 재생해 주세요.');
  } else if (f.kind === 'text') {
    el = Object.assign(document.createElement('pre'), { textContent: await f.blob.text() });
  } else {
    el = Object.assign(document.createElement('div'), { className: 'empty-state', textContent: '이 형식은 브라우저 미리보기를 지원하지 않아요. 원본을 내려받아 확인해 주세요.' });
  }
  const button = Object.assign(document.createElement('button'), { className: 'secondary', textContent: '원본 내려받기 ↓' });
  button.onclick = () => download(f.blob, f.name);
  body.append(el, button);
  $('#preview-dialog').showModal();
}

// ── 정리 노트 (입력하면 잠시 뒤 자동 저장) ──
let noteTimer = null;

function setSaveStatus(text) { const s = $('.save-status'); if (s) s.textContent = text }
const savedText = ok => ok ? '브라우저에 저장됨' : '저장 실패 · 노트를 내려받아 주세요';

// 대기 중인 자동 저장을 바로 실행합니다. 탭을 옮기거나 수업을 닫기 전에 부릅니다.
async function flushNote() {
  if (!noteTimer) return;
  clearTimeout(noteTimer);
  noteTimer = null;
  setSaveStatus(savedText(await save()));
}

function renderNotes(l, panel) {
  panel.innerHTML = html`
    <div class="note-layout">
      <div>
        <div class="field-label"><b>나의 정리 노트</b><span class="save-status">브라우저에 저장됨</span></div>
        <textarea id="note-editor" aria-label="정리 노트" placeholder="Claude에서 받은 요약·정리를 여기에 붙여 넣으세요. 나의 필기와 자료 근거도 함께 적을 수 있어요.">${l.notes}</textarea>
        <div class="note-tools">
          <button class="primary" id="save-note">노트 저장</button>
          <button class="secondary" id="insert-template">정리 틀 넣기</button>
          <button class="secondary" id="export-note">노트 내려받기 ↓</button>
        </div>
      </div>
      <aside class="side-note">
        <h3>근거가 있는 공부</h3>
        <p>① 자료에 있는 내용<br>② 나의 해석<br>③ 추가 확인할 내용을 구분해 보세요.</p>
        <p>근거를 남길 때는<br>「자료명 · 12쪽」 또는<br>「녹음명 · 18:20」처럼 적어 주세요.</p>
        <hr>
        <p><b>받은 요약을 나의 노트로</b><br>Claude에서 받은 답변을 왼쪽에 붙여 넣으세요. 입력하면 자동 저장되며, 노트 저장 버튼으로도 저장할 수 있어요. 수식·단위·자료 근거는 원본과 확인해 주세요.</p>
      </aside>
    </div>`;

  const editor = $('#note-editor');
  editor.oninput = () => {
    l.notes = editor.value;
    setSaveStatus('저장 중…');
    clearTimeout(noteTimer);
    noteTimer = setTimeout(flushNote, NOTE_SAVE_DELAY);
  };
  $('#save-note').onclick = async () => {
    clearTimeout(noteTimer);
    noteTimer = null;
    const ok = await save();
    setSaveStatus(savedText(ok));
    if (ok) toast('정리 노트를 저장했어요.');
  };
  $('#insert-template').onclick = async () => {
    l.notes += (l.notes ? '\n\n' : '') + NOTE_TEMPLATE;
    editor.value = l.notes;
    setSaveStatus(savedText(await save()));
  };
  $('#export-note').onclick = () => download(lessonMarkdown(l), l.name + '.md');
}

// ── 질문 노트 ──
function renderQuestions(l, panel) {
  panel.innerHTML = html`
    <div class="note-layout">
      <div>
        <label class="field-label" for="question-text"><b>어떤 부분이 헷갈렸나요?</b></label>
        <textarea class="small" id="question-text" maxlength="4000" placeholder="예: 12쪽에서 반력의 방향을 위쪽으로 가정하는 이유가 궁금해요."></textarea>
        <input id="question-ref" maxlength="200" placeholder="근거 메모: 자료명 · 페이지 또는 녹음 시간" aria-label="질문 근거 메모">
        <div class="note-tools"><button class="primary" id="save-question">질문 저장하기</button></div>
        <div id="question-list"></div>
      </div>
      <aside class="side-note">
        <h3>질문을 잃어버리지 않도록</h3>
        <p>모르는 부분과 관련 자료 위치를 함께 기록해 두세요.</p>
        <p><b>질문하고, 이해한 내용을 남겨요.</b><br>저장한 질문을 Claude에게 직접 물어보세요. 받은 답변은 정리 노트에 붙여 넣어 보관하면 돼요.</p>
      </aside>
    </div>`;

  const list = $('#question-list');
  const draw = () => {
    list.innerHTML = l.questions.length
      ? html`${l.questions.map(q => html`
          <div class="question-item">
            <button data-remove="${q.id}">삭제</button>
            <small>질문 저장됨 · 답변 대기</small>
            <p>${q.text}</p>
            <small>${q.ref || '근거 위치 미기록'}</small>
          </div>`)}`
      : '<div class="empty-state">질문 하나가 이해의 시작이에요.</div>';
  };
  draw();

  list.onclick = async e => {
    const btn = e.target.closest('[data-remove]');
    if (!btn) return;
    l.questions = l.questions.filter(q => q.id !== btn.dataset.remove);
    await save();
    draw();
    updateCard(l);
  };
  $('#save-question').onclick = async () => {
    const text = $('#question-text').value.trim();
    if (!text) { toast('질문 내용을 적어 주세요.'); return }
    l.questions.push({ id: uid(), text, ref: $('#question-ref').value.trim(), created: Date.now() });
    if (!await save()) return;
    $('#question-text').value = '';
    $('#question-ref').value = '';
    draw();
    updateCard(l);
    toast('질문을 저장했어요.');
  };
}

// ── 복습 체크 ──
function renderReview(l, panel) {
  panel.innerHTML = html`
    <div class="review-top"><b>이 수업, 얼마나 이해했나요?</b><span id="review-count"></span></div>
    <div class="progress-track"><div class="progress-fill"></div></div>
    ${CHECKS.map((text, i) => html`
      <label class="check-row"><input type="checkbox" data-check="${i}" ${l.checks.includes(i) ? 'checked' : ''}>${text}</label>`)}
    <p class="tip">체크는 나의 자기평가예요. AI가 학습 내용의 정확성을 검증했다는 의미는 아니에요.</p>
    <button class="danger" id="delete-lesson">이 수업과 저장된 파일 삭제</button>`;

  const drawProgress = () => {
    $('#review-count').textContent = `${l.checks.length} / ${CHECKS.length} 완료`;
    panel.querySelector('.progress-fill').style.width = (l.checks.length / CHECKS.length * 100) + '%';
  };
  drawProgress();

  panel.onchange = async e => {
    const box = e.target.closest('[data-check]');
    if (!box) return;
    const i = Number(box.dataset.check);
    l.checks = box.checked ? [...new Set([...l.checks, i])] : l.checks.filter(x => x !== i);
    drawProgress();
    updateCard(l);
    await save();
  };
  $('#delete-lesson').onclick = async () => {
    if (recording?.lessonId === l.id) { toast('이 수업을 녹음하는 중이에요. 녹음을 먼저 멈춰 주세요.'); return }
    if (!confirm(`“${l.name}” 수업과 이 브라우저에 저장된 자료·노트·질문을 모두 삭제할까요?`)) return;
    await deleteLessonFiles(l.id);
    state.lessons = state.lessons.filter(x => x.id !== l.id);
    ui.selected = null;
    await save();
    await renderDetail();
    await renderList();
    toast('수업을 삭제했어요.');
  };
}

// ════════════════════════════════════════════
//  내보내기
// ════════════════════════════════════════════
function lessonMarkdown(l) {
  return [
    `# ${l.name}`, '',
    `과목: ${l.course}`,
    `수업일: ${l.date}` + (l.demo ? '\n체험용 예시' : ''), '',
    l.notes, '',
    '## 질문 노트',
    ...l.questions.map(q => `- ${q.text}` + (q.ref ? ` (근거 메모: ${q.ref})` : '')), '',
    '## 복습 체크',
    ...CHECKS.map((t, i) => `- [${l.checks.includes(i) ? 'x' : ' '}] ${t}`),
  ].join('\n');
}

function exportAll() {
  if (!state.lessons.length) { toast('내보낼 노트가 없어요.'); return }
  download(state.lessons.map(lessonMarkdown).join('\n\n---\n\n'), `공학노트_전체노트_${today()}.md`);
  toast('노트·질문·체크를 내보냈어요. 원본 파일은 포함되지 않아요.');
}

// ════════════════════════════════════════════
//  녹음
//   5초마다 조각을 저장해서, 녹음 중 앱이 닫히거나 휴대폰이 꺼져도 그때까지의 녹음은 다음에 열 때 복구돼요.
// ════════════════════════════════════════════
const CHUNK_MS = 5000;
const RECORD_BITRATE = 64000;   // 말소리용. 90분에 약 43MB
const RECORD_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'];  // 크롬·파이어폭스는 webm, 사파리는 mp4
let recording = null;

// 통화용 음성 처리는 멀리서 들리는 교수님 목소리를 잡음으로 보고 깎아 내서 끕니다. (사파리는 일부를 무시할 수 있어요)
const LECTURE_MIC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 };

// 작은 소리는 키우고(×4, 약 +12dB) 큰 소리는 눌러서(압축) 찢어지지 않게 합니다. 강의실 뒤쪽에서도 또렷하게 들리도록.
function boostForLecture(ctx, stream) {
  const source = ctx.createMediaStreamSource(stream);
  const gain = ctx.createGain();
  gain.gain.value = 4;
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -20;
  compressor.knee.value = 10;
  compressor.ratio.value = 12;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;
  const out = ctx.createMediaStreamDestination();
  out.channelCount = 1;
  source.connect(gain).connect(compressor).connect(out);
  ctx.resume();
  return out.stream;
}

const chunkStore = mode => db.transaction('chunks', mode).objectStore('chunks');

function formatDuration(ms) {
  const t = Math.floor(ms / 1000), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  const two = n => String(n).padStart(2, '0');
  return (h ? h + ':' : '') + two(m) + ':' + two(s);
}

function recordingName(started, ext, recovered) {
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(started);
  return `녹음${recovered ? '(복구됨)' : ''} ${stamp.replace(':', '시 ')}분.${ext}`;
}

// 한 녹음의 조각들을 하나의 파일로 합쳐 자료에 넣고 조각을 지웁니다. 한 트랜잭션이라 실패하면 조각이 그대로 남아 다음에 다시 시도돼요.
async function finalizeRecording(recId, recovered) {
  const chunks = await result(chunkStore('readonly').index('recId').getAll(recId));
  if (!chunks.length) return null;
  const { lessonId, mime, ext, started } = chunks[0];
  const blob = new Blob(chunks.map(c => c.blob), { type: mime });
  const record = { id: uid(), lessonId, name: recordingName(started, ext, recovered), size: blob.size, ext, kind: 'audio', blob, created: Date.now() };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['files', 'chunks'], 'readwrite');
    tx.objectStore('files').put(record);
    chunks.forEach(c => tx.objectStore('chunks').delete(c.key));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  return record;
}

// 지난번에 멈추지 못한 녹음(앱 종료·화면 꺼짐 등)을 파일로 복구합니다.
// shortcut: 그사이 수업이 지워졌다면 복구된 녹음은 화면에 보이지 않음, 필요해지면 다른 수업에 붙이도록 바꿀 것.
async function recoverRecordings() {
  const chunks = await result(chunkStore('readonly').getAll());
  let recovered = 0;
  for (const recId of new Set(chunks.map(c => c.recId))) {
    try { if (await finalizeRecording(recId, true)) recovered++ } catch { /* 조각은 남겨 두고 다음에 다시 시도 */ }
  }
  if (recovered) toast(`앱이 닫히기 전까지 녹음된 ${recovered}개를 복구해서 수업 자료에 넣었어요.`);
}

async function startRecording() {
  if (recording || !currentLesson()) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    info('녹음할 수 없어요', '<p>이 브라우저는 녹음을 지원하지 않아요. 최신 Chrome이나 Safari에서 열어 주세요.</p>');
    return;
  }
  // 사파리는 버튼을 누른 순간에 만든 AudioContext만 소리를 내보내서, 마이크 권한을 묻기 전에 만들어 둡니다.
  const ctx = window.AudioContext ? new AudioContext() : null;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: LECTURE_MIC }) }
  catch {
    ctx?.close();
    info('마이크를 쓸 수 없어요', '<p>마이크 권한이 꺼져 있어요. 브라우저 주소창 옆의 사이트 설정에서 마이크를 허용한 뒤 다시 눌러 주세요.</p>');
    return;
  }
  const recordStream = ctx ? boostForLecture(ctx, stream) : stream;
  // 마이크가 끊기면(이어폰 분리, 전화 수신 등) 증폭된 쪽은 계속 살아 있으므로 직접 멈춥니다.
  stream.getAudioTracks().forEach(t => { t.onended = () => stopRecording() });
  const preferred = RECORD_TYPES.find(t => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(recordStream, { ...(preferred && { mimeType: preferred }), audioBitsPerSecond: RECORD_BITRATE });
  const mime = recorder.mimeType || preferred || 'audio/webm';
  const rec = {
    recorder, stream, lessonId: ui.selected, recId: uid(), started: Date.now(),
    mime, ext: mime.includes('mp4') ? 'm4a' : 'webm', writing: Promise.resolve(), warned: false,
  };

  recorder.ondataavailable = e => {
    if (!e.data.size) return;
    const chunk = { recId: rec.recId, lessonId: rec.lessonId, mime: rec.mime, ext: rec.ext, started: rec.started, blob: e.data };
    // 순서대로 저장되도록 이어 붙입니다.
    rec.writing = rec.writing.then(() => write('chunks', s => s.add(chunk))).catch(() => {
      if (rec.warned) return;
      rec.warned = true;
      info('저장 공간이 부족해요', '<p>녹음을 이어서 저장하지 못하고 있어요. 지금 멈추면 여기까지는 저장돼요.</p>');
    });
  };
  // 중지 버튼뿐 아니라 마이크가 끊겨도(이어폰 분리, 전화 수신 등) 여기로 와요.
  recorder.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    ctx?.close();
    clearInterval(rec.timer);
    rec.wakeLock?.release().catch(() => {});
    await rec.writing;
    recording = null;
    updateRecordingUI();
    try {
      const file = await finalizeRecording(rec.recId, false);
      if (!file) { toast('녹음된 내용이 없어서 저장하지 않았어요.'); return }
      toast(`녹음(${formatDuration(Date.now() - rec.started)})을 수업 자료에 저장했어요.`);
    } catch {
      info('녹음을 파일로 합치지 못했어요', '<p>녹음 조각은 그대로 남아 있어요. 앱을 다시 열면 자동으로 복구해요.</p>');
      return;
    }
    const l = state.lessons.find(x => x.id === rec.lessonId);
    if (l) updateCard(l);
    if (ui.selected !== rec.lessonId) return;
    // 노트를 쓰는 중이면 화면을 다시 그리지 않고 자료 개수만 바꿔요.
    if (ui.tab === 'materials') renderDetail(); else $('#file-count').textContent = await countFiles(rec.lessonId);
  };

  recording = rec;
  recorder.start(CHUNK_MS);
  rec.timer = setInterval(() => { $('#record-time').textContent = formatDuration(Date.now() - rec.started) }, 1000);
  $('#record-time').textContent = '00:00';
  keepScreenOn();
  updateRecordingUI();
  toast('녹음을 시작했어요. 정리 노트를 쓰면서 녹음할 수 있어요.');
}

function stopRecording() {
  if (recording?.recorder.state !== 'inactive') recording?.recorder.stop();
}

// 휴대폰 화면이 꺼지면 녹음이 멈출 수 있어서, 녹음하는 동안 화면이 켜져 있도록 요청합니다.
async function keepScreenOn() {
  try { if (recording && navigator.wakeLock) recording.wakeLock = await navigator.wakeLock.request('screen') } catch { /* 지원하지 않는 브라우저 */ }
}

function updateRecordingUI() {
  const btn = $('#record-btn');
  document.body.classList.toggle('recording', !!recording);
  $('#record-bar').hidden = !recording;
  if (recording) $('#record-lesson').textContent = state.lessons.find(l => l.id === recording.lessonId)?.name || '';
  btn.disabled = !!recording;
  btn.textContent = !recording ? '● 녹음' : recording.lessonId === ui.selected ? '● 녹음 중' : '다른 수업 녹음 중';
}

// ════════════════════════════════════════════
//  백업·복원 (기기 사이에 옮기기)
//   파일 구조: "GHNOTE1\n"(8바이트) + 머리말 길이(4바이트) + 머리말 JSON + 첨부 파일 원본을 차례로 이어 붙임
//   원본을 Blob 그대로 이어 붙여서 큰 녹음 파일도 메모리에 한꺼번에 올리지 않아요.
// ════════════════════════════════════════════
const BACKUP_MAGIC = 'GHNOTE1\n';

async function exportBackup() {
  await flushNote();
  const files = await result(db.transaction('files').objectStore('files').getAll());
  let offset = 0;
  const entries = files.map(({ blob, ...meta }) => {
    const entry = { ...meta, offset, length: blob.size, type: blob.type };
    offset += blob.size;
    return entry;
  });
  const head = new TextEncoder().encode(JSON.stringify({ version: 1, exported: Date.now(), state, files: entries }));
  const headLength = new Uint8Array(4);
  new DataView(headLength.buffer).setUint32(0, head.length);
  download(new Blob([BACKUP_MAGIC, headLength, head, ...files.map(f => f.blob)], { type: 'application/octet-stream' }), `공학노트_백업_${today()}.ghnote`);
  toast(`수업 ${state.lessons.length}개와 파일 ${files.length}개를 백업 파일로 내려받았어요.`);
}

const isLesson = l => l && ['id', 'name', 'course', 'date', 'notes'].every(k => typeof l[k] === 'string') && Array.isArray(l.questions) && Array.isArray(l.checks);
const isFileEntry = (f, dataEnd) => f && ['id', 'lessonId', 'name', 'ext', 'kind'].every(k => typeof f[k] === 'string')
  && Number.isInteger(f.offset) && Number.isInteger(f.length) && f.offset >= 0 && f.length >= 0 && f.offset + f.length <= dataEnd;

// 백업 파일을 읽고 형식을 검사합니다. 잘못된 파일이면 null.
async function readBackup(file) {
  try {
    if (await file.slice(0, 8).text() !== BACKUP_MAGIC) return null;
    const headLength = new DataView(await file.slice(8, 12).arrayBuffer()).getUint32(0);
    const dataStart = 12 + headLength;
    const backup = JSON.parse(await file.slice(12, dataStart).text());
    const s = backup?.state;
    const valid = Array.isArray(s?.courses) && s.courses.every(c => typeof c === 'string')
      && Array.isArray(s.lessons) && s.lessons.every(isLesson)
      && Array.isArray(backup.files) && backup.files.every(f => isFileEntry(f, file.size - dataStart));
    return valid ? { ...backup, dataStart } : null;
  } catch { return null }
}

// 합치기 방식: 새 수업·파일은 추가하고, 이 기기에 있는 것은 지우지 않습니다.
// 양쪽에 다 있는데 내용이 다른 수업만 덮어쓸지 물어봅니다.
async function importBackup(file) {
  const backup = await readBackup(file);
  if (!backup) { info('복원할 수 없어요', '<p>공학노트 백업 파일(.ghnote)이 아니거나 파일이 손상됐어요.</p>'); return }
  await flushNote();

  const mine = new Map(state.lessons.map(l => [l.id, l]));
  const added = backup.state.lessons.filter(l => !mine.has(l.id));
  const changed = backup.state.lessons.filter(l => mine.has(l.id) && JSON.stringify(mine.get(l.id)) !== JSON.stringify(l));
  const overwrite = changed.length > 0 && confirm(
    `이 기기에도 있는 수업 ${changed.length}개가 백업과 내용이 달라요.\n\n`
    + changed.map(l => '· ' + l.name).join('\n')
    + '\n\n확인: 백업 내용으로 덮어써요.\n취소: 이 기기의 내용을 그대로 둬요.');

  // 파일을 먼저 넣고 마지막에 수업 목록을 저장합니다. 중간에 실패해도 기존 수업은 그대로예요.
  let restoredFiles = 0;
  for (const { offset, length, type, ...meta } of backup.files) {
    if (await result(db.transaction('files').objectStore('files').count(meta.id))) continue;
    const start = backup.dataStart + offset;
    // 원본 파일 조각 대신 복사본을 저장해야 일부 브라우저(사파리)에서도 안전하게 남아요.
    const blob = new Blob([await file.slice(start, start + length).arrayBuffer()], { type: type || '' });
    try {
      await write('files', s => s.put({ ...meta, size: length, blob }));
      restoredFiles++;
    } catch {
      info('복원이 중단됐어요', html`<p>저장 공간이 부족해서 ${meta.name}부터 복원하지 못했어요. 기존 수업은 그대로예요. 공간을 확보한 뒤 같은 백업 파일로 다시 복원하면 이어서 들어가요.</p>`);
      break;
    }
  }

  const fromBackup = new Map(backup.state.lessons.map(l => [l.id, l]));
  state.lessons = [...added, ...state.lessons.map(l => overwrite && changed.includes(fromBackup.get(l.id)) ? fromBackup.get(l.id) : l)];
  state.courses = [...new Set([...state.courses, ...backup.state.courses, ...backup.state.lessons.map(l => l.course)])];
  if (!await save()) return;
  await renderList();
  await renderDetail();
  toast(added.length || overwrite || restoredFiles
    ? `수업 ${added.length}개 추가${overwrite ? `, ${changed.length}개 덮어씀` : ''} · 파일 ${restoredFiles}개 복원했어요.`
    : '백업의 내용이 이미 모두 이 기기에 있어요.');
}

// ════════════════════════════════════════════
//  시작
// ════════════════════════════════════════════
function bindEvents() {
  $('[data-view="all"]').onclick = () => { ui.filter = 'all'; renderList() };
  $('#courses').onclick = e => { const b = e.target.closest('[data-course]'); if (b) { ui.filter = b.dataset.course; renderList() } };
  $('#search').oninput = () => { clearTimeout(renderList.timer); renderList.timer = setTimeout(renderList, SEARCH_DELAY) };
  $('#lesson-grid').onclick = e => {
    const b = e.target.closest('[data-lesson],[data-add-lesson]');
    if (!b) return;
    if (b.dataset.lesson) openLesson(b.dataset.lesson); else showLessonForm();
  };

  $('#new-lesson').onclick = () => showLessonForm();
  $('#edit-lesson').onclick = () => showLessonForm(ui.selected);
  $('#close-detail').onclick = closeLesson;
  $('#lesson-form').onsubmit = submitLessonForm;
  $('#add-course').onclick = () => { $('#course-form').reset(); $('#course-dialog').showModal(); $('#course-name').focus() };
  $('#course-form').onsubmit = submitCourseForm;
  document.querySelectorAll('[data-tab]').forEach(b => { b.onclick = async () => { await flushNote(); ui.tab = b.dataset.tab; renderDetail() } });

  const fileInput = $('#file-input');
  fileInput.accept = Object.keys(FILE_KINDS).map(ext => '.' + ext).join(',');
  fileInput.onchange = () => addFiles([...fileInput.files]);

  $('#export-all').onclick = exportAll;
  $('#record-btn').onclick = startRecording;
  $('#record-stop').onclick = stopRecording;
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepScreenOn() });
  window.addEventListener('beforeunload', e => { if (recording) e.preventDefault() });

  $('#backup').onclick = exportBackup;
  const restoreInput = $('#restore-input');
  $('#restore').onclick = () => restoreInput.click();
  restoreInput.onchange = async () => {
    const file = restoreInput.files[0];
    restoreInput.value = '';
    if (file) await importBackup(file);
  };
  $('#guide').onclick = () => info('공학노트 사용 안내', $('#guide-content').innerHTML);
  document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close() });
  $('#preview-dialog').addEventListener('close', () => $('#preview-body').querySelectorAll('audio,video').forEach(m => m.pause()));
  window.addEventListener('pagehide', () => { if (state) persist(); releaseUrls() });
}

async function init() {
  try {
    db = await openDb();
    state = await loadState();
    if (!state) { state = initialState(); await persist() }
    // 휴대폰 브라우저가 저장 공간이 부족할 때 자료를 자동으로 지우지 않도록 요청합니다.
    navigator.storage?.persist?.();
  } catch {
    info('저장 공간을 사용할 수 없어요', '<p>브라우저가 로컬 저장을 허용하지 않고 있어요. 일반 브라우저에서 다시 열고 사이트 저장 설정을 확인해 주세요. 현재 파일과 노트는 저장할 수 없어요.</p>');
    document.querySelectorAll('[data-close]').forEach(b => { b.onclick = () => b.closest('dialog').close() });
    return;
  }
  bindEvents();
  await recoverRecordings().catch(() => {});  // 복구가 안 돼도 앱은 열려야 해요. 조각은 남아 다음에 다시 시도돼요.
  await renderList();
}

init();

// 오프라인·홈 화면 앱용. 내 컴퓨터 서버(http)에서는 등록하지 않습니다.
if (location.protocol === 'https:' && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
