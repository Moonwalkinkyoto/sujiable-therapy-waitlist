/**
 * 치료 이용인 대기자 관리 — 서버(Apps Script)
 *
 * 구조
 *  - 스프레드시트 1개(관리자만 공유). 탭 3개: 이용인마스터 / 대기명단 / 로그
 *  - 이 스크립트를 웹앱으로 배포(USER_DEPLOYING 실행, 접근=DOMAIN → 기관 계정 로그인 필수).
 *  - 대기순번은 저장하지 않는다. 조회 시 (영역 + 대기일자 + 대기상태='대기') 로 계산.
 *
 * 역할 3단계 (roleOf_)
 *  - 관리자 admin : ADMINLIST. 전부 + 가져오기 + 스프레드시트(raw) 소유. 원칙적으로 1명.
 *  - 담당자 staff : STAFFLIST. 입력 / 검색 / 현황·통계 / 상태변경 / 대기연장.
 *  - 조회   view  : 그 외 기관 로그인 사용자 전원. 검색만. 결과는 이름 + 치료영역 + 순번(n/총원)만.
 *  - STAFFLIST 미설정(최초 이행 구간)에는 기존 ALLOWLIST/그룹을 담당자로 간주한다.
 *
 * 최초 1회: 편집기에서 setup() 실행 → 권한 승인 → 스프레드시트 생성됨.
 */

const AREAS = ['물리', '작업', '언어', '미술', '음악', '놀이', '특수교육', '주간이용센터'];
// 2026-11-04: 감각통합·스마트시지각은 작업으로 통합(치료사 1명, 대부분 중복 참여). 예전 이름이 들어오면 작업으로 본다.
const MERGED_AREAS = { '감각통합': '작업', '스마트시지각': '작업', '시지각': '작업' };
const STATUSES = ['대기', '치료이용', '종결', '취소', '보류', '연령초과'];  // 2026-11-11 종결 추가 (치료 끝남, 재대기 선택 가능)
const SEXES = ['남', '여'];
const DIS_LEVELS = ['심한', '심하지 않은'];   // 장애 정도
const BENEFITS = ['유', '무'];               // 수급 유무

// 장애유형 표준값: 장애인복지법 15종 + 췌장장애(2026.07 신규) = 16종, + 중복장애 + 미등록 = 18.
const DIS_BASE = ['지체장애', '뇌병변장애', '시각장애', '청각장애', '언어장애', '지적장애',
  '자폐성장애', '정신장애', '신장장애', '심장장애', '호흡기장애', '간장애',
  '안면장애', '장루요루장애', '뇌전증장애', '췌장장애'];
const DIS_TYPES = DIS_BASE.concat(['중복장애', '미등록']);
// 사회진단/개별지원계획 유효기간 (개월). 이 기간 이내면 유효.
const SADAN_VALID_MONTHS = 36;

// 영역별 이용 연령 상한 (만 나이). 없는 영역은 제한 없음.
// (감각통합·스마트시지각은 2026-11-04 작업으로 통합됨)
const AGE_LIMIT = { '작업': 12, '놀이': 12, '언어': 15, '특수교육': 17, '주간이용센터': 45 };  // 주간이용센터: 만 45세 미만 (2026-12-18 팀장님)
// 규정: 만 N세까지는 이용 가능(만 N세 11개월도 유지). 만 (N+1)세가 되는 순간(=(N+1)번째 생일) 초과 → 삭제.
//   놀이(N=12): 13번째 생일부터 연령초과
//   언어(N=15): 16번째 생일부터 연령초과
const KEY_LAST_EXPIRE = 'LAST_EXPIRE_YMD';

const PROP = PropertiesService.getScriptProperties();
const KEY_SS = 'SPREADSHEET_ID';
const KEY_SEQ = 'DAEGI_SEQ';
const KEY_ALLOW = 'ALLOWLIST';   // (레거시) 콤마구분 이메일. STAFFLIST 미설정 시 담당자로 간주.
const KEY_ADMIN = 'ADMINLIST';   // 관리자 이메일. 가져오기 등 관리자 전용.
const KEY_STAFF = 'STAFFLIST';   // 담당자 이메일. 입력·상태변경·대기연장 가능. 미설정이면 ALLOWLIST 로 폴백.
const KEY_GROUPS = 'ALLOWGROUPS'; // 콤마구분 구글그룹 주소. (레거시 폴백용)
// setup() 실행 시 자동으로 등록할 그룹 (일반 열람자)
const DEFAULT_ALLOW_GROUPS = ['shspm@sujiable.or.kr'];

const KEY_LOG_ARCHIVE = 'LOGARCHIVE_SS';  // 로그 아카이브 스프레드시트 ID
const LOG_MAX_ROWS = 100000;              // 로그가 이 행수를 넘으면 오래된 행을 아카이브로 이관
const LOG_KEEP_ROWS = 50000;              // 이관 후 원본 로그에 남길 최근 행수

const MASTER = '이용인마스터';
const WAIT = '대기명단';
const LOG = '로그';
const SEND_LOG = '발송이력';
const SEND_LOG_COLS = ['연번', '대기ID', '마일스톤', '수신번호', '발송일시', '결과', '이용인번호', '치료영역'];

// 퐁당넷(Pongdang.net) SMS 발송 API 인증정보. setSmsCredentials() 로 한 번만 설정.
const KEY_SMS_ID = 'SMS_P_ID';
const KEY_SMS_CODE = 'SMS_P_CODE';
const KEY_SMS_RETURNTEL = 'SMS_RETURNTEL';   // 회신번호(발신자로 표시될 번호)
const SMS_ENDPOINT = 'http://www.pongdang.net/client/sendsms.aspx';
const KEY_SMS_AREA_PHONES = 'SMS_AREA_PHONES'; // JSON 문자열: {"작업":"031-...", "언어":"031-...", ...} - setAreaPhones() 로 설정
// 마일스톤별 문자 문구. {이름}/{영역}/{기간}/{전화} 치환. 90byte 초과분은 sendSmsMaybeSplit_ 이 (1/2) 표시로 자동 분할함.
const BUCKET_PERIOD = { 'D-2년': '24개월', 'D-1년': '12개월', 'D-3개월': '3개월', 'D-1개월': '1개월' };
const SMS_TEMPLATES = {
  'D-2년': '[용인시수지장애인복지관]\n{이름}님, {영역} 대기 연령제한 약{기간} 전입니다.\n문의 {전화}',
  'D-1년': '[용인시수지장애인복지관]\n{이름}님, {영역} 대기 연령제한 약{기간} 전입니다.\n문의 {전화}',
  'D-3개월': '[용인시수지장애인복지관]\n{이름}님, {영역} 대기 연령제한 약{기간} 전입니다.\n문의 {전화}',
  'D-1개월': '[용인시수지장애인복지관]\n{이름}님, {영역} 대기 연령제한 약{기간} 전입니다.\n문의 {전화}',
  '초과': '[용인시수지장애인복지관]\n{이름}님, {영역} 대기 연령제한일이 도래하였습니다.\n문의 {전화}',
};

// 물리 시트 컬럼 순서와 반드시 일치해야 함 (positional write 있음 + assertMasterLayout_ 로 검증).
// 컬럼을 옮기려면 이 배열 + 아래 api_addEntries 의 setValues/appendRow 배열 + import 의 newMasterRows 를 함께 고칠 것.
// 시트가 이 순서와 다르면 편집기에서 reorderMasterColumns() 실행.
const MASTER_COLS = ['연번', '이용인번호', '이름', '생년월일', '성별', '핸드폰', '장애유형', '주장애', '부장애', '장애정도', '수급유무', '최초등록일', '수정일시', '사회진단일', '사회진단메모', '오전가능', '감면구분'];
// 웹앱 입력 시 이용인번호 형식: 연도 4자리 + '-' + 3자리 (예: 2026-001)
const IYONGIN_FORMAT = /^(19|20)\d{2}-\d{3}$/;
const WAIT_COLS = ['연번', '대기ID', '이용인번호', '치료영역', '대기일자', '대기상태', '재대기여부', '상담내용', '비고', '등록일시', '등록자', '상태변경일시', '상태변경자', '순번기준일'];
// 순번기준일: 비어 있으면 대기일자로 순번을 매긴다. 기존 명단의 순서를 그대로 옮길 때만 채운다(가져오기). 화면의 대기일자는 바꾸지 않음.
function rankKey_(r) { return ymd_(r['순번기준일']) || ymd_(r['대기일자']); }
const LOG_COLS = ['일시', '사용자', '동작', '상세'];

// ============================================================
// 최초 설치
// ============================================================
function setup() {
  let ss;
  const existing = PROP.getProperty(KEY_SS);
  if (existing) {
    try { ss = SpreadsheetApp.openById(existing); } catch (e) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('치료 이용인 대기자 관리');
    PROP.setProperty(KEY_SS, ss.getId());
  }
  ensureSheet_(ss, MASTER, MASTER_COLS);
  ensureSheet_(ss, WAIT, WAIT_COLS);
  ensureSheet_(ss, LOG, LOG_COLS);
  const first = ss.getSheets()[0];
  if (first.getName() === 'Sheet1' || first.getName() === '시트1') ss.deleteSheet(first);

  if (!PROP.getProperty(KEY_SEQ)) PROP.setProperty(KEY_SEQ, '0');
  const me = Session.getEffectiveUser().getEmail();
  if (!PROP.getProperty(KEY_ALLOW)) PROP.setProperty(KEY_ALLOW, me);
  if (!PROP.getProperty(KEY_ADMIN)) PROP.setProperty(KEY_ADMIN, me);
  DEFAULT_ALLOW_GROUPS.forEach(g => addToProp_(KEY_GROUPS, g));

  log_('setup', '스프레드시트 준비 완료: ' + ss.getUrl());
  return ss.getUrl();
}

function ensureSheet_(ss, name, cols) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  alignColumns_(sh, cols);
  if (cols[0] === '연번') renumber_(sh);
  return sh;
}

// 헤더를 cols 와 맞춘다. 새 열은 올바른 위치에 끼워넣어 기존 데이터를 보존한다.
// (열 추가/삽입만 지원. 순서 변경·삭제는 하지 않음.)
function alignColumns_(sh, cols) {
  if (sh.getLastRow() === 0) { // 완전 빈 시트
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    return;
  }
  if (sh.getMaxColumns() < cols.length) {
    sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
  }
  let cur = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(v => String(v).trim());
  for (let i = 0; i < cols.length; i++) {
    if (cur[i] === cols[i]) continue;
    // cols[i] 가 오른쪽 어딘가에 이미 있으면 순서문제 → 건드리지 않음
    if (cur.indexOf(cols[i], i) !== -1) continue;
    sh.insertColumnBefore(i + 1);
    cur.splice(i, 0, '');
  }
  const have = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), cols.length)).getValues()[0];
  if (have.slice(0, cols.length).join('') !== cols.join('')) {
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  }
  sh.setFrozenRows(1);
}

// A열(연번) = 데이터 행 순번 1..N 로 다시 채운다. (행 삭제는 소프트삭제라 순번은 = 행위치)
function renumber_(sh) {
  const n = sh.getLastRow() - 1;
  if (n <= 0) return;
  const seq = [];
  for (let i = 1; i <= n; i++) seq.push([i]);
  sh.getRange(2, 1, n, 1).setValues(seq);
}

// 수동 재정렬용 (필요 시 편집기에서 실행)
function renumberAll() {
  const ss = getSS_();
  renumber_(ss.getSheetByName(MASTER));
  renumber_(ss.getSheetByName(WAIT));
  return '연번 재정렬 완료';
}

// 편의: 역할 이메일 등록/조회 (편집기에서 실행)
function addStaff(email) { addToProp_(KEY_STAFF, email); return PROP.getProperty(KEY_STAFF); }
function removeStaff(email) {
  const e = String(email || '').trim().toLowerCase();
  PROP.setProperty(KEY_STAFF, list_(KEY_STAFF).filter(x => x !== e).join(','));
  return PROP.getProperty(KEY_STAFF);
}
function addAdminUser(email) { addToProp_(KEY_ADMIN, email); addToProp_(KEY_STAFF, email); }
function removeAdminUser(email) {
  const e = String(email || '').trim().toLowerCase();
  PROP.setProperty(KEY_ADMIN, list_(KEY_ADMIN).filter(x => x !== e).join(','));
  return PROP.getProperty(KEY_ADMIN);
}
function addAllowedUser(email) { addToProp_(KEY_ALLOW, email); }   // 레거시
function addAllowedGroup(groupEmail) { addToProp_(KEY_GROUPS, groupEmail); }
function removeAllowedGroup(groupEmail) {
  const g = String(groupEmail || '').trim().toLowerCase();
  PROP.setProperty(KEY_GROUPS, list_(KEY_GROUPS).filter(x => x !== g).join(','));
}

// STAFFLIST 를 명시적으로 확정한다. 미설정 상태면 기존 ALLOWLIST(+그룹 폴백은 제외)를 그대로 복사.
// 이후로는 addStaff/removeStaff 로만 관리하면 되고 ALLOWLIST 변화에 영향받지 않는다.
function migrateAllowToStaff() {
  const admins = list_(KEY_ADMIN);
  const merged = [];
  list_(KEY_STAFF).concat(list_(KEY_ALLOW)).forEach(e => {
    if (e && merged.indexOf(e) === -1) merged.push(e);
  });
  admins.forEach(e => { if (e && merged.indexOf(e) === -1) merged.push(e); });
  PROP.setProperty(KEY_STAFF, merged.join(','));
  const report = { staff: merged, admins: admins };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// 1회성: 기존 대기명단의 '배정' 상태를 새 명칭 '치료이용'으로 일괄 변경 (2026-09-23 라벨 변경).
// STATUSES 상수는 이미 '치료이용'으로 바뀌어 있어 새 상태변경은 자동으로 새 이름으로 저장됨 —
// 이 함수는 과거에 '배정'으로 저장된 기존 행만 맞춰준다. 편집기에서 한 번만 실행.
function migrateAssignedLabel() {
  const wSh = getSS_().getSheetByName(WAIT);
  const idxStatus = WAIT_COLS.indexOf('대기상태') + 1;
  let n = 0;
  rows_(WAIT).forEach(r => {
    if (r['대기상태'] === '배정') {
      wSh.getRange(r._row, idxStatus).setValue('치료이용');
      n++;
    }
  });
  log_('migrate', "'배정' → '치료이용' 라벨 일괄 변경: " + n + '건');
  return n + '건 변경 완료';
}

function showConfig() {
  const staffArr = staffList_();
  const cfg = {
    spreadsheet: PROP.getProperty(KEY_SS),
    admin: PROP.getProperty(KEY_ADMIN) || '(없음)',
    staff_설정값: PROP.getProperty(KEY_STAFF) || '(미설정)',
    staff_적용중_수: staffArr.length,
    staff_적용중_목록: staffArr,
    allow_legacy: PROP.getProperty(KEY_ALLOW) || '(없음)',
    groups: PROP.getProperty(KEY_GROUPS) || '(없음)',
    logArchive: PROP.getProperty(KEY_LOG_ARCHIVE) || '(없음)',
  };
  Logger.log(JSON.stringify(cfg, null, 2));
  return cfg;
}

/**
 * 구글시트에서 이메일 형태 문자열을 모두 찾아 지정한 명단(스크립트 속성)에 일괄 등록.
 * 추가만 하고 기존 항목은 삭제하지 않는다.
 */
function seedListFromSheet_(key, sheetId) {
  sheetId = String(sheetId || '').trim();
  if (!sheetId) throw new Error('시트 ID를 넣으세요.');
  let src;
  try { src = SpreadsheetApp.openById(sheetId); }
  catch (e) { throw new Error('시트를 열 수 없습니다(ID/공유 권한 확인): ' + e.message); }

  const re = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi;
  const found = {};
  src.getSheets().forEach(sh => {
    const rng = sh.getDataRange();
    if (!rng) return;
    rng.getValues().forEach(row => row.forEach(cell => {
      const s = String(cell || '');
      let m;
      while ((m = re.exec(s)) !== null) found[m[0].trim().toLowerCase()] = true;
    }));
  });

  const before = list_(key);
  const emails = Object.keys(found).sort();
  const added = [], already = [];
  emails.forEach(e => {
    if (before.indexOf(e) !== -1) already.push(e);
    else { addToProp_(key, e); added.push(e); }
  });
  const report = { 대상: key, 시트에서찾음: emails.length, 신규등록: added.length, 기존: already.length, 등록목록: added, 현재명단: PROP.getProperty(key) };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// 담당자 명단을 시트에서 채운다. 무인자 버전은 팀원 명단 시트 ID 고정.
function seedStaffFromSheet(sheetId) { return seedListFromSheet_(KEY_STAFF, sheetId); }
function seedStaffFromGroupSheet() { return seedListFromSheet_(KEY_STAFF, '1QgZPappeqc05VOOn3DKEf1KkEHwXVZ4WE-xhZD5mOMk'); }

// 레거시 호환 (기존 ALLOWLIST 로 등록)
function seedAllowFromSheet(sheetId) { return seedListFromSheet_(KEY_ALLOW, sheetId); }
function seedAllowFromGroupSheet() { return seedListFromSheet_(KEY_ALLOW, '1QgZPappeqc05VOOn3DKEf1KkEHwXVZ4WE-xhZD5mOMk'); }
function addToProp_(key, email) {
  email = String(email || '').trim().toLowerCase();
  if (!email) return;
  const cur = (PROP.getProperty(key) || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (cur.indexOf(email) === -1) cur.push(email);
  PROP.setProperty(key, cur.join(','));
}

// ============================================================
// 공통
// ============================================================
function getSS_() {
  const id = PROP.getProperty(KEY_SS);
  if (!id) throw new Error('아직 초기화되지 않았습니다. 편집기에서 setup() 을 실행하세요.');
  return SpreadsheetApp.openById(id);
}
function me_() { return String(Session.getActiveUser().getEmail() || '').toLowerCase(); }
function list_(key) { return (PROP.getProperty(key) || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean); }

// 등록된 구글그룹의 멤버인지 확인. 그룹을 조회할 권한이 없으면 false.
function inAllowedGroup_(email) {
  const groups = list_(KEY_GROUPS);
  for (let i = 0; i < groups.length; i++) {
    try {
      if (GroupsApp.getGroupByEmail(groups[i]).hasUser(email)) return true;
    } catch (e) { /* 그룹 조회 불가 → 무시 */ }
  }
  return false;
}

// 담당자 유효 명단: STAFFLIST 우선. 아직 한 번도 설정 안 됐으면 레거시 ALLOWLIST 로 폴백(무중단 이행).
function staffList_() {
  if (PROP.getProperty(KEY_STAFF) != null) return list_(KEY_STAFF);
  return list_(KEY_ALLOW);
}
// 역할 판정: 'admin' | 'staff' | 'view'
function roleOf_() {
  const m = me_();
  if (!m) return 'public';  // 미로그인(익명) → 공개 순번 조회 전용
  if (list_(KEY_ADMIN).indexOf(m) !== -1) return 'admin';
  if (staffList_().indexOf(m) !== -1) return 'staff';
  if (PROP.getProperty(KEY_STAFF) == null && inAllowedGroup_(m)) return 'staff';  // 레거시 그룹 폴백
  return 'view';
}
function isAdmin_() { return roleOf_() === 'admin'; }
function isStaff_() { const r = roleOf_(); return r === 'admin' || r === 'staff'; }

function requireLogin_() {
  if (!me_()) throw new Error('기관 구글 계정(@sujiable.or.kr)으로 로그인이 필요합니다.');
}
function requireStaff_() {
  if (!isStaff_()) throw new Error('이 작업은 담당자 이상만 가능합니다. (현재 계정: ' + (me_() || '미로그인') + ')');
}
function requireAdmin_() {
  if (!isAdmin_()) throw new Error('이 작업은 관리자만 가능합니다. (현재 계정: ' + (me_() || '미로그인') + ')');
}

function log_(action, detail) {
  try {
    getSS_().getSheetByName(LOG).appendRow([new Date(), me_() || Session.getEffectiveUser().getEmail(), action, String(detail || '')]);
  } catch (e) { /* 로그 실패는 무시 */ }
}

function rows_(sheetName) {
  const sh = getSS_().getSheetByName(sheetName);
  const vals = sh.getDataRange().getValues();
  const head = vals.shift();
  return vals.map((r, i) => {
    const o = { _row: i + 2 };
    head.forEach((h, c) => o[h] = r[c]);
    return o;
  });
}

// 사회진단/개별지원계획 유효 판정. 반환: { 상태:'유효'|'만료'|'없음', 일자, 경과개월 }
function sadanStatus_(dateVal) {
  const s = ymd_(dateVal);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { 상태: '없음', 일자: '', 경과개월: null };
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const now = new Date();
  const months = (now.getFullYear() - d.getFullYear()) * 12 + (now.getMonth() - d.getMonth()) - (now.getDate() < d.getDate() ? 1 : 0);
  return { 상태: months <= SADAN_VALID_MONTHS ? '유효' : '만료', 일자: s, 경과개월: months };
}

// 장애유형 자유표기 → 표준값. 반환:
//   { ok, canon, 주, 부, note }  — canon 은 DIS_TYPES 중 하나. ok=false 면 판정 불가(수동).
// 토큰은 이미 공백 제거 + 끝의 '장애' 제거된 상태로 들어온다. 순서 중요(간질→뇌전증이 간보다 먼저).
const DIS_SYNONYM = [
  [/^자폐|자폐성|자폐스펙트럼|asd|전반적발달/i, '자폐성장애'],
  [/^뇌병변|뇌성마비|뇌졸중|편마비|하반신마비|사지마비/, '뇌병변장애'],
  [/뇌전증|간질/, '뇌전증장애'],
  [/^지체|지체부자유|절단|척수|소아마비|골형성/, '지체장애'],
  [/^시각|시력|저시력|맹$|약시|망막/, '시각장애'],
  [/^청각|난청|농아$|청력|달팽이관/, '청각장애'],
  [/^언어|의사소통|말더듬|조음/, '언어장애'],
  [/^지적|정신지체|지능|경계선지능/, '지적장애'],
  [/^정신$|조현|우울|양극성|정신질환|정신재활/, '정신장애'],
  [/^신장|콩팥|신부전|투석|만성신/, '신장장애'],
  [/^심장|심부전|심질환|선천성심/, '심장장애'],
  [/호흡기|폐질환|만성폐|산소요법|기관지/, '호흡기장애'],
  [/^간$|간경화|간부전|^간염|간이식|간경변/, '간장애'],
  [/안면/, '안면장애'],
  [/장루|요루/, '장루요루장애'],
  [/췌장|당뇨성췌/, '췌장장애'],
];
const DIS_NONE = /^(미등록|없음|해당없음|해당사항없음|무|미해당|미신청|미상|불명|미정|확인중|-|\.|n\/?a)$/i;
function disCanonToken_(tok) {
  const t = String(tok || '').replace(/\s+/g, '').replace(/장애$/, '');
  if (!t) return '';
  for (let i = 0; i < DIS_SYNONYM.length; i++) if (DIS_SYNONYM[i][0].test(t)) return DIS_SYNONYM[i][1];
  return '';
}
function canonDisType_(raw) {
  const s0 = String(raw == null ? '' : raw).trim();
  if (!s0 || DIS_NONE.test(s0.replace(/\s+/g, ''))) return { ok: true, canon: '미등록', 주: '', 부: '', note: '' };
  const hadDup = /중복|증복|복합|동반|병합/.test(s0);
  const toks = s0.split(/[,/·+&;∙・]|및|과(?![가-힣])|와(?![가-힣])|\s+/).map(x => x.trim()).filter(Boolean);
  const types = [];
  toks.forEach(t => {
    if (/^(중복|증복|복합|동반|장애|및|기타)$/.test(t.replace(/\s+/g, ''))) return;
    const c = disCanonToken_(t);
    if (c && types.indexOf(c) === -1) types.push(c);
  });
  if (types.length >= 2) {
    return { ok: true, canon: '중복장애', 주: types[0], 부: types[1], note: types.length > 2 ? ('추가유형 무시: ' + types.slice(2).join(',')) : '' };
  }
  if (types.length === 1) {
    if (hadDup) return { ok: false, canon: '중복장애', 주: types[0], 부: '', note: '중복 표기인데 부장애 미상 — 수동확인' };
    return { ok: true, canon: types[0], 주: '', 부: '', note: '' };
  }
  if (hadDup) return { ok: false, canon: '중복장애', 주: '', 부: '', note: '중복 표기인데 유형 판별 불가 — 수동확인' };
  return { ok: false, canon: '', 주: '', 부: '', note: '표준값 매핑 실패 — 수동확인' };
}

function ymd_(v) {
  if (v instanceof Date) return isNaN(v) ? '' : Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
  const s = String(v == null ? '' : v).trim();
  // 문자열 어디에 있든 YYYY(구분자)M(구분자)D 를 뽑아 정규화. "2015. 11. 18.", "2015년 11월 18일", "2015-11-18-" 등 모두 흡수
  let m = s.match(/(\d{4})\s*[.\-\/년]\s*(\d{1,2})\s*[.\-\/월]\s*(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  m = s.match(/(\d{4})(\d{2})(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  return s.replace(/[\s.\-/]+$/, ''); // 그래도 안 되면 꼬리 기호만 제거
}
function calcAge_(dob) {
  const s = ymd_(dob);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const b = new Date(+m[1], +m[2] - 1, +m[3]);
  const t = new Date();
  let a = t.getFullYear() - b.getFullYear();
  const md = (t.getMonth() - b.getMonth()) || (t.getDate() - b.getDate());
  if (md < 0) a--;
  return a;
}
// 연령제한 계산: 없는 영역이면 null, 있으면 {제한나이, 제한도래일, 남은일수, 남은개월, 버킷}
// 버킷: '초과' | 'D-1개월' | 'D-3개월' | 'D-1년' | 'D-2년' | null(아직 여유 있음)
function ageAlertFor_(dob, area) {
  const limit = AGE_LIMIT[area];
  if (limit == null) return null;
  const s = ymd_(dob);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  // 제한도래일 = (N+1)번째 생일. 그 날 만 (N+1)세가 되므로 초과 → 삭제.
  const due = new Date(+m[1] + limit + 1, +m[2] - 1, +m[3]);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((due - today) / 86400000);
  let bucket = null;
  if (days <= 0) bucket = '초과';
  else if (days <= 31) bucket = 'D-1개월';
  else if (days <= 92) bucket = 'D-3개월';
  else if (days <= 366) bucket = 'D-1년';
  else if (days <= 731) bucket = 'D-2년';
  return {
    제한나이: limit,
    제한도래일: Utilities.formatDate(due, 'Asia/Seoul', 'yyyy-MM-dd'),
    남은일수: days,
    남은개월: Math.round(days / 30.44),
    버킷: bucket,
  };
}

function nextSeq_() { return nextSeqBlock_(1)[0]; }

// n개의 대기ID를 한 번에 예약. ['D00001', ...] 배열 반환.
function nextSeqBlock_(n) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let cur = parseInt(PROP.getProperty(KEY_SEQ) || '0', 10) || 0;
    const ids = [];
    for (let i = 0; i < n; i++) ids.push('D' + Utilities.formatString('%05d', ++cur));
    PROP.setProperty(KEY_SEQ, String(cur));
    return ids;
  } finally { lock.releaseLock(); }
}

// 영역별 순번: 대기상태='대기' 인 행을 (대기일자, 등록일시) 오름차순 정렬한 순위
function rankMap_(area) {
  const list = rows_(WAIT)
    .filter(r => r['치료영역'] === area && r['대기상태'] === '대기')
    .sort((a, b) => (rankKey_(a).localeCompare(rankKey_(b)))
      || (new Date(a['등록일시']) - new Date(b['등록일시'])));
  const map = {};
  list.forEach((r, i) => map[r['대기ID']] = { rank: i + 1, total: list.length });
  return map;
}

// ============================================================
// 웹앱
// ============================================================
function doGet(e) {
  // GitHub Pages fetch 호출: ?fn=api_xxx&p={"key":"val"}
  if (e && e.parameter && e.parameter.fn) {
    return dispatchApi_(e.parameter.fn, e.parameter.p ? JSON.parse(e.parameter.p) : {});
  }
  const t = HtmlService.createTemplateFromFile('index');
  // ?role=staff | ?role=view 로 열면 관리자/담당자가 하위 역할 화면을 미리볼 수 있다. (권한 상승은 불가)
  const role = (e && e.parameter && e.parameter.role) ? String(e.parameter.role) : '';
  t.previewRole = (['view', 'user', 'staff', 'admin'].indexOf(role) !== -1) ? (role === 'user' ? 'view' : role) : '';
  return t.evaluate()
    .setTitle('치료 대기자 관리')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

// GitHub Pages 에서 fetch()로 호출하는 JSON API 엔드포인트
function doPost(e) {
  var data;
  try { data = JSON.parse(e.postData.contents); } catch (ex) { return jsonOut_({error: 'Invalid JSON'}); }
  return dispatchApi_(data.fn, data.p);
}

function dispatchApi_(fn, p) {
  var FNS = {
    api_bootstrap: api_bootstrap, api_lookupUser: api_lookupUser,
    api_addEntries: api_addEntries, api_search: api_search,
    api_publicSearch: api_publicSearch, api_areaWaitlist: api_areaWaitlist,
    api_rosterList: api_rosterList, api_exportWaitlistXlsx: api_exportWaitlistXlsx,
    api_areaBoard: api_areaBoard, api_ageAlerts: api_ageAlerts,
    api_areaStats: api_areaStats, api_changeStatus: api_changeStatus,
    api_updateSadan: api_updateSadan, api_addAreas: api_addAreas,
    api_extendWait: api_extendWait, api_updateWait: api_updateWait,
    api_setConsult: api_setConsult, api_appendConsult: api_appendConsult,
    api_importFromSource: api_importFromSource,
    api_importJugan: api_importJugan,
  };
  if (!FNS[fn]) return jsonOut_({error: 'Unknown function: ' + fn});
  try { return jsonOut_({result: FNS[fn](p)}); }
  catch (err) { return jsonOut_({error: err.message}); }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function api_bootstrap(p) {
  const realRole = roleOf_();
  // 공개(미로그인) 접근 허용: 순번 조회 전용 UI
  if (realRole === 'public') {
    return { areas: AREAS, me: null, role: 'public', realRole: 'public',
             isAdmin: false, isStaff: false, preview: '', statuses: [], sadanMonths: 0 };
  }
  requireLogin_();
  let role = realRole;
  const pr = (p && p.previewRole) ? String(p.previewRole) : '';
  // 하위 역할 미리보기만 허용 (상승 불가). 서버는 모든 쓰기에서 실제 계정 역할을 다시 확인한다.
  if (pr === 'view') role = 'view';
  else if (pr === 'staff' && realRole === 'admin') role = 'staff';
  return {
    areas: AREAS, statuses: STATUSES, sexes: SEXES,
    disLevels: DIS_LEVELS, benefits: BENEFITS,
    disTypes: DIS_TYPES, disBase: DIS_BASE, sadanMonths: SADAN_VALID_MONTHS,
    me: me_(),
    role: role, realRole: realRole,
    isAdmin: role === 'admin', isStaff: role === 'admin' || role === 'staff',
    preview: pr,
  };
}

function api_lookupUser(iyongin) {
  requireStaff_();
  iyongin = String(iyongin || '').trim().replace(/[‐-―﹘﹣－]/g, '-');
  if (!iyongin) return null;
  const m = rows_(MASTER).find(r => String(r['이용인번호']).trim() === iyongin);
  if (!m) return null;
  return {
    이용인번호: String(m['이용인번호']).trim(),
    이름: m['이름'], 생년월일: ymd_(m['생년월일']), 연령: calcAge_(m['생년월일']),
    성별: m['성별'], 핸드폰: m['핸드폰'], 장애유형: m['장애유형'],
    주장애: m['주장애'] || '', 부장애: m['부장애'] || '',
    장애정도: m['장애정도'], 수급유무: m['수급유무'],
    사회진단일: ymd_(m['사회진단일']), 사회진단메모: m['사회진단메모'] || '', 오전가능: m['오전가능'] || '',
    감면구분: m['감면구분'] || '',
  };
}

function api_addEntries(p) {
  requireStaff_();
  assertMasterLayout_();
  const iyongin = String(p.이용인번호 || '').trim().replace(/[‐-―﹘﹣－]/g, '-');
  const name = String(p.이름 || '').trim();
  const writer = String(p.입력자 || '').trim().slice(0, 20);
  const dob = ymd_(p.생년월일);
  const areas = (p.영역 || []).filter(a => AREAS.indexOf(a) !== -1);
  const waitDate = ymd_(p.대기일자);
  if (!iyongin) throw new Error('이용인번호는 필수입니다.');
  if (!IYONGIN_FORMAT.test(iyongin)) throw new Error('이용인번호는 2026-001 형태(연도 4자리-숫자 3자리)로 입력해야 합니다.');
  if (!writer) throw new Error('입력자(직원 이름)를 입력하세요.');
  if (!name) throw new Error('이름은 필수입니다.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) throw new Error('생년월일 형식이 올바르지 않습니다 (YYYY-MM-DD).');
  if (!areas.length) throw new Error('치료영역을 1개 이상 선택하세요.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(waitDate)) throw new Error('대기일자 형식이 올바르지 않습니다.');
  if (p.성별 && SEXES.indexOf(p.성별) === -1) throw new Error('성별 값이 올바르지 않습니다.');
  if (p.장애정도 && DIS_LEVELS.indexOf(p.장애정도) === -1) throw new Error('장애 정도 값이 올바르지 않습니다.');
  if (p.수급유무 && BENEFITS.indexOf(p.수급유무) === -1) throw new Error('수급 유무 값이 올바르지 않습니다.');
  if (p.장애유형 && DIS_TYPES.indexOf(p.장애유형) === -1) throw new Error('장애유형 값이 표준 목록에 없습니다.');
  if (p.주장애 && DIS_BASE.indexOf(p.주장애) === -1) throw new Error('주장애 값이 올바르지 않습니다.');
  if (p.부장애 && DIS_BASE.indexOf(p.부장애) === -1) throw new Error('부장애 값이 올바르지 않습니다.');
  const sadanDate = p.사회진단일 ? ymd_(p.사회진단일) : '';
  if (sadanDate && !/^\d{4}-\d{2}-\d{2}$/.test(sadanDate)) throw new Error('사회진단일 형식이 올바르지 않습니다 (YYYY-MM-DD).');
  const gam = p.수급유무 === '유' ? String(p.감면구분 || '').trim().slice(0, 30) : '';
  if (p.수급유무 === '유' && !gam) throw new Error('수급 유무가 「유」이면 감면 사유를 선택하세요.');
  const juDis = p.장애유형 === '중복장애' ? (p.주장애 || '') : '';
  const buDis = p.장애유형 === '중복장애' ? (p.부장애 || '') : '';

  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const now = new Date();

  // 마스터 upsert  (A열=연번은 건드리지 않는다 → 2열부터 기록)
  const mAll = rows_(MASTER);
  const mHit = mAll.find(r => String(r['이용인번호']).trim() === iyongin);
  let masterAdded = false;
  // ↓ 배열 순서 = MASTER_COLS 순서 (연번 제외, 이용인번호부터). 컬럼 순서 바뀌면 여기도 같이 고칠 것.
  // MASTER_COLS: 이용인번호,이름,생년월일,성별,핸드폰,장애유형,주장애,부장애,장애정도,수급유무,최초등록일,수정일시,사회진단일,사회진단메모
  const keepJu = p.장애유형 === '중복장애' ? juDis : (p.장애유형 ? '' : (mHit ? (mHit['주장애'] || '') : ''));
  const keepBu = p.장애유형 === '중복장애' ? buDis : (p.장애유형 ? '' : (mHit ? (mHit['부장애'] || '') : ''));
  if (mHit) {
    mSh.getRange(mHit._row, 2, 1, MASTER_COLS.length - 1).setValues([[
      iyongin, name, dob, p.성별 || mHit['성별'], p.핸드폰 || mHit['핸드폰'],
      p.장애유형 || mHit['장애유형'], keepJu, keepBu,
      p.장애정도 || mHit['장애정도'], p.수급유무 || mHit['수급유무'],
      mHit['최초등록일'] || now, now,
      sadanDate || ymd_(mHit['사회진단일']) || '',
      (p.사회진단메모 != null && p.사회진단메모 !== '') ? String(p.사회진단메모) : (mHit['사회진단메모'] || ''),
      p.오전가능 ? '가능' : '',
      p.수급유무 ? gam : (mHit['감면구분'] || ''),   // 등록 화면 입력값. 원본 명단에 값이 있으면 연동 때 원본 값으로 맞춰진다 (RosterSync.js)
    ]]);
  } else {
    mSh.appendRow(['', iyongin, name, dob, p.성별 || '', p.핸드폰 || '', p.장애유형 || '',
      juDis, buDis, p.장애정도 || '', p.수급유무 || '', now, now,
      sadanDate, String(p.사회진단메모 || ''), p.오전가능 ? '가능' : '', gam]);
    masterAdded = true;
  }

  // 대기명단: 영역별 행 추가 (같은 영역에 이미 '대기' 행이 있으면 건너뜀)
  const wSh = ss.getSheetByName(WAIT);
  const openByArea = {};
  rows_(WAIT).forEach(r => {
    if (String(r['이용인번호']).trim() === iyongin && r['대기상태'] === '대기') openByArea[r['치료영역']] = true;
  });
  const added = [], skipped = [];
  areas.forEach(area => {
    if (openByArea[area]) { skipped.push(area); return; }
    const id = nextSeq_();
    wSh.appendRow([
      '', id, iyongin, area, waitDate, '대기', p.재대기 ? '재대기' : '신규',
      String(p.상담내용 || ''), String(p.비고 || ''), now, writer + ' (' + me_() + ')', '', '', '',
    ]);
    added.push(area);
  });
  if (masterAdded) renumber_(mSh);
  if (added.length) renumber_(wSh);
  log_('add', iyongin + ' / ' + name + ' / 입력자:' + writer + ' / 추가:[' + added.join(',') + '] 생략:[' + skipped.join(',') + ']');
  return { added: added, skipped: skipped };
}

function api_search(p) {
  requireLogin_();
  const name = String(p.이름 || '').trim();
  const dobRaw = String(p.생년월일 || '').trim();
  const dob = dobRaw ? ymd_(dobRaw) : '';
  if (dob && !/^\d{4}-\d{2}-\d{2}$/.test(dob)) throw new Error('생년월일은 YYYY-MM-DD 형태로 입력하세요 (비워 두어도 됩니다).');

  // 조회 역할(또는 담당자 이상이 조회 화면 미리보기)이면 최소 정보만 반환: 이름 + 치료영역 + 순번.
  const realStaff = isStaff_();
  const asView = !realStaff || (p && p.as === 'view');

  // 2026-11-05 검색 방식: 이름 일부(괄호 안 보호자명·한국이름 포함, 띄어쓰기 무시) 또는 이용인번호. 생년월일은 선택.
  // 1명이면 바로 상세, 2명 이상이면 후보 목록(이름·생년월일·이용인번호·대기 영역) → 고른 이용인번호로 다시 호출.
  const master = rows_(MASTER);
  const pickNo = canonIyongin_(p.이용인번호 || '');
  const asNo = canonIyongin_(name);
  let hits;
  if (pickNo.ok) hits = master.filter(r => canonIyongin_(r['이용인번호']).canon === pickNo.canon);
  else if (asNo.ok) hits = master.filter(r => canonIyongin_(r['이용인번호']).canon === asNo.canon);
  else {
    const key = name.replace(/\s+/g, '');
    if (key.length < 2) throw new Error('이름(또는 이용인번호)을 2글자 이상 입력하세요.');
    hits = master.filter(r => String(r['이름']).replace(/\s+/g, '').indexOf(key) !== -1);
    if (dob) hits = hits.filter(r => ymd_(r['생년월일']) === dob);
    // 정확히 같은 이름(괄호 뺀 이름 포함)이 있으면 앞으로
    const exact = r => String(r['이름']).trim() === name || stripGuardian_(r['이름']) === stripGuardian_(name);
    hits.sort((a, b) => (exact(b) ? 1 : 0) - (exact(a) ? 1 : 0) || String(a['이름']).localeCompare(String(b['이름'])));
  }
  if (!pickNo.ok && dob && asNo.ok) hits = hits.filter(r => ymd_(r['생년월일']) === dob);
  if (!hits.length) return { found: false };
  if (hits.length > 1) {
    const LIMIT = 50;
    const openAreas = {};
    rows_(WAIT).forEach(r => {
      if (r['대기상태'] !== '대기') return;
      const k = String(r['이용인번호']).trim();
      (openAreas[k] = openAreas[k] || []).indexOf(r['치료영역']) === -1 && openAreas[k].push(r['치료영역']);
    });
    log_('search', '후보 ' + hits.length + '명');
    return {
      found: false, more: hits.length > LIMIT,
      candidates: hits.slice(0, LIMIT).map(r => {
        const k = String(r['이용인번호']).trim();
        return { 이용인번호: k, 이름: String(r['이름']).trim(), 생년월일: ymd_(r['생년월일']), 영역: (openAreas[k] || []).sort((a, b) => AREAS.indexOf(a) - AREAS.indexOf(b)) };
      }),
    };
  }
  const person = hits[0];

  const iyongin = String(person['이용인번호']).trim();
  const ranks = {};
  AREAS.forEach(a => ranks[a] = rankMap_(a));

  if (asView) {
    const vwaits = rows_(WAIT)
      .filter(r => String(r['이용인번호']).trim() === iyongin && r['대기상태'] === '대기')
      .map(r => {
        const rk = ranks[r['치료영역']][r['대기ID']] || null;
        return { 치료영역: r['치료영역'], 순번: rk ? rk.rank : '', 영역대기총원: rk ? rk.total : '' };
      })
      .sort((a, b) => AREAS.indexOf(a.치료영역) - AREAS.indexOf(b.치료영역));
    return { found: true, view: true, person: { 이름: person['이름'] }, waits: vwaits };
  }

  const waits = rows_(WAIT)
    .filter(r => String(r['이용인번호']).trim() === iyongin)
    .sort((a, b) => new Date(b['등록일시']) - new Date(a['등록일시']))
    .map(r => {
      const rk = (r['대기상태'] === '대기') ? (ranks[r['치료영역']][r['대기ID']] || null) : null;
      const al = ageAlertFor_(person['생년월일'], r['치료영역']);
      return {
        대기ID: r['대기ID'], 치료영역: r['치료영역'], 대기일자: ymd_(r['대기일자']),
        대기상태: r['대기상태'], 재대기여부: r['재대기여부'],
        상담내용: r['상담내용'], 비고: r['비고'],
        순번: rk ? rk.rank : '', 영역대기총원: rk ? rk.total : '',
        등록일시: ymd_(r['등록일시']), 등록자: r['등록자'],
        연령경고: (al && al.버킷) ? al.버킷 : '',
        제한도래일: al ? al.제한도래일 : '',
      };
    });

  const sad = sadanFor_(person, sadanHistMap_());
  return {
    found: true,
    person: {
      이용인번호: iyongin, 이름: person['이름'], 생년월일: ymd_(person['생년월일']), 연령: calcAge_(person['생년월일']),
      성별: person['성별'], 핸드폰: person['핸드폰'], 장애유형: person['장애유형'],
      주장애: person['주장애'] || '', 부장애: person['부장애'] || '',
      장애정도: person['장애정도'], 수급유무: person['수급유무'],
      사회진단일: sad.일자, 사회진단상태: sad.상태, 사회진단경과개월: sad.경과개월, 사회진단이력: sad.이력, 재진단예정: sad.재진단예정,
      사회진단메모: person['사회진단메모'] || '', 오전가능: person['오전가능'] || '', 감면구분: person['감면구분'] || '',
    },
    waits: waits,
  };
}

// 공개 순번 조회 (미로그인 허용): 정확한 이름 + 생년월일 필수. 순번만 반환, 전체 대기 인원 미포함.
function api_publicSearch(p) {
  const name = String(p.이름 || '').trim();
  const dobRaw = String(p.생년월일 || '').trim();
  if (!name) throw new Error('이름을 입력하세요.');
  if (!dobRaw) throw new Error('생년월일도 함께 입력해야 조회할 수 있습니다. (예: 2010-05-23)');
  const dob = ymd_(dobRaw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) throw new Error('생년월일은 YYYY-MM-DD 형태로 입력하세요.');

  const master = rows_(MASTER);
  // 정확한 이름 일치: 저장된 이름에서 괄호 안 보호자명 제거 후 비교
  const hits = master.filter(r => {
    const stored = stripGuardian_(String(r['이름']).trim());
    return stored === name && ymd_(r['생년월일']) === dob;
  });

  if (!hits.length) return { found: false };
  const person = hits[0];
  const iyongin = String(person['이용인번호']).trim();

  const ranks = {};
  AREAS.forEach(a => ranks[a] = rankMap_(a));

  const waits = rows_(WAIT)
    .filter(r => String(r['이용인번호']).trim() === iyongin && r['대기상태'] === '대기')
    .map(r => {
      const rk = ranks[r['치료영역']][r['대기ID']] || null;
      return { 치료영역: r['치료영역'], 순번: rk ? rk.rank : null };
    })
    .sort((a, b) => AREAS.indexOf(a.치료영역) - AREAS.indexOf(b.치료영역));

  log_('공개검색', stripGuardian_(name) + ' (' + dob + ')');
  return { found: true, person: { 이름: person['이름'] }, waits };
}

// 영역별 대기명단 (담당자용): 한 치료영역의 '대기' 건을 순번대로 인적사항과 함께 반환.
function api_areaWaitlist(p) {
  requireStaff_();
  const area = String(p && p.area || '').trim();
  if (AREAS.indexOf(area) === -1) throw new Error('치료영역을 선택하세요.');
  lazyExpire_();
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);
  const SH = sadanHistMap_();
  const list = rows_(WAIT)
    .filter(r => r['치료영역'] === area && r['대기상태'] === '대기')
    .sort((a, b) => (rankKey_(a).localeCompare(rankKey_(b)))
      || (new Date(a['등록일시']) - new Date(b['등록일시'])))
    .map((r, i) => {
      const key = String(r['이용인번호']).trim();
      const m = master[key] || {};
      const al = ageAlertFor_(m['생년월일'], area);
      const sad = sadanFor_(m, SH);
      return {
        순번: i + 1, 대기ID: r['대기ID'], 치료영역: area,
        이용인번호: key, 이름: m['이름'] || '(미등록)',
        생년월일: ymd_(m['생년월일']), 연령: calcAge_(m['생년월일']),
        성별: m['성별'] || '', 핸드폰: m['핸드폰'] || '',
        장애유형: m['장애유형'] || '', 주장애: m['주장애'] || '', 부장애: m['부장애'] || '',
        수급유무: m['수급유무'] || '', 장애정도: m['장애정도'] || '',
        재대기여부: r['재대기여부'] || '', 상담내용: r['상담내용'] || '', 비고: r['비고'] || '',
        대기일자: ymd_(r['대기일자']),
        연령경고: (al && al.버킷) ? al.버킷 : '',
        사회진단일: sad.일자, 사회진단상태: sad.상태, 사회진단메모: m['사회진단메모'] || '', 오전가능: m['오전가능'] || '',
        사회진단이력: sad.이력, 재진단예정: sad.재진단예정,
        감면구분: m['감면구분'] || '',
      };
    });
  return { area: area, total: list.length, list: list };
}

// 명단 조회 (담당자용): 한 치료영역의 전체 대기건(모든 상태 포함)을 반환.
// 대기번호 = 이 영역 안에서 등록된 순서로 1..N (등록일시 오름차순, 상태 무관 — '검색' 탭 순번과 달리
// 대기 상태가 아닌 건도 포함해 번호를 매긴다). 표시도 그 번호 오름차순(작은 번호가 위로). 필터링은 클라이언트에서.
function api_rosterList(p) {
  requireStaff_();
  const area = String(p && p.area || '').trim();
  const ALL = area === '__ALL__';   // 전체 영역 (신규 등록 확인용) — 대기번호는 영역별로 따로 매김
  if (!ALL && AREAS.indexOf(area) === -1) throw new Error('치료영역을 선택하세요.');
  lazyExpire_();
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);
  const allWait = rows_(WAIT);
  const SH = sadanHistMap_();
  let areaRows = [];
  (ALL ? AREAS : [area]).forEach(a => {
    const rs = allWait.filter(r => r['치료영역'] === a);
    rs.sort((x, y) => (rankKey_(x).localeCompare(rankKey_(y)))
      || (new Date(x['등록일시']) - new Date(y['등록일시'])));
    rs.forEach((r, i) => { r._대기번호 = i + 1; });
    areaRows = areaRows.concat(rs);
  });
  const list = areaRows.map(r => {
    const key = String(r['이용인번호']).trim();
    const m = master[key] || {};
    const sad = sadanFor_(m, SH);
    const al = ageAlertFor_(m['생년월일'], area);
    return {
      대기번호: r._대기번호, 대기ID: r['대기ID'],
      이용인번호: key, 이름: m['이름'] || '(미등록)',
      생년월일: ymd_(m['생년월일']), 연령: calcAge_(m['생년월일']),
      성별: m['성별'] || '', 핸드폰: m['핸드폰'] || '',
      장애유형: m['장애유형'] || '', 주장애: m['주장애'] || '', 부장애: m['부장애'] || '',
      장애정도: m['장애정도'] || '', 수급유무: m['수급유무'] || '',
      사회진단일: sad.일자, 사회진단상태: sad.상태, 사회진단메모: m['사회진단메모'] || '', 오전가능: m['오전가능'] || '',
      사회진단이력: sad.이력, 재진단예정: sad.재진단예정,
      감면구분: m['감면구분'] || '',
      재대기여부: r['재대기여부'] || '', 상담내용: r['상담내용'] || '', 비고: r['비고'] || '',
      치료영역: r['치료영역'],
      등록자: String(r['등록자'] || ''), 등록일시: ymd_(r['등록일시']),
      등록일시T: (r['등록일시'] instanceof Date) ? Utilities.formatDate(r['등록일시'], 'Asia/Seoul', "yyyy-MM-dd'T'HH:mm:ss") : String(r['등록일시'] || ''),
      대기상태: r['대기상태'], 대기일자: ymd_(r['대기일자']),
      연령경고: (al && al.버킷) ? al.버킷 : '',
    };
  });
  return { area: area, total: list.length, list: list };
}

// 월말 홈페이지 게시용 치료 대기명단 내보내기 (관리자 전용): 치료영역별로 대기번호·이름·생년월일 3열 xlsx를 만들어 base64로 반환한다.
// 대기번호 = 그 영역의 현재 '대기' 상태 건만 순번대로 1..N (대기일자·등록일시 오름차순) — 명단조회 표의 대기번호(전체 등록 이력
// 기준)와는 다른, 실제 대기 줄 순서 개념이다. 취소·치료이용 등은 제외.
// 구현: 영역별 임시 스프레드시트를 만들어 값을 채운 뒤 Sheets 내보내기(export?format=xlsx) URL로 바이너리를 받아오고, 임시파일은 삭제한다.
function api_exportWaitlistXlsx() {
  requireAdmin_();
  lazyExpire_();
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);
  const ym = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM');
  const files = AREAS.map(area => {
    const list = rows_(WAIT)
      .filter(r => r['치료영역'] === area && r['대기상태'] === '대기')
      .sort((a, b) => (rankKey_(a).localeCompare(rankKey_(b)))
        || (new Date(a['등록일시']) - new Date(b['등록일시'])));
    const tmp = SpreadsheetApp.create('tmp_export_' + area + '_' + ym);
    let b64;
    try {
      const sh = tmp.getSheets()[0];
      const rowsOut = [['대기번호', '이름', '생년월일']];
      list.forEach((r, i) => {
        const m = master[String(r['이용인번호']).trim()] || {};
        rowsOut.push([i + 1, m['이름'] || '', ymd_(m['생년월일'])]);
      });
      sh.getRange(1, 1, rowsOut.length, 3).setValues(rowsOut);
      SpreadsheetApp.flush();
      const url = 'https://docs.google.com/spreadsheets/d/' + tmp.getId() + '/export?format=xlsx';
      const resp = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
      b64 = Utilities.base64Encode(resp.getContent());
    } finally {
      DriveApp.getFileById(tmp.getId()).setTrashed(true);
    }
    return { area: area, filename: area + '_치료대기명단_' + ym + '.xlsx', base64: b64, count: list.length };
  });
  log_('export', '치료대기명단 xlsx 내보내기 (' + ym + ')');
  return { ym: ym, files: files };
}

function api_areaBoard() {
  requireStaff_();
  lazyExpire_();
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = { 이름: r['이름'], 생년월일: r['생년월일'] });
  const out = {};
  AREAS.forEach(area => {
    const list = rows_(WAIT)
      .filter(r => r['치료영역'] === area && r['대기상태'] === '대기')
      .sort((a, b) => (rankKey_(a).localeCompare(rankKey_(b)))
        || (new Date(a['등록일시']) - new Date(b['등록일시'])))
      .map((r, i) => {
        const key = String(r['이용인번호']).trim();
        const mm = master[key] || {};
        const al = ageAlertFor_(mm.생년월일, area);
        return {
          순번: i + 1, 이용인번호: key, 이름: mm.이름 || '(미등록)',
          대기일자: ymd_(r['대기일자']), 재대기여부: r['재대기여부'], 대기ID: r['대기ID'],
          연령경고: (al && al.버킷) ? al.버킷 : '',
        };
      });
    out[area] = list;
  });
  return out;
}

// 연령제한 현황
//   upcoming : 아직 '대기' 인데 제한 임박 (D-2년 ~ D-1개월)
//   expired  : 최근 30일 내 자동으로 '연령초과' 전환된 건
//   p.areas (선택) : 이 영역들만
function api_ageAlerts(p) {
  requireStaff_();
  lazyExpire_();
  const pick = (p && p.areas && p.areas.length) ? {} : null;
  if (pick) (p.areas || []).forEach(a => pick[a] = true);
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);
  const order = { 'D-1개월': 1, 'D-3개월': 2, 'D-1년': 3, 'D-2년': 4, '초과': 0 };
  const upcoming = [];
  const expired = [];
  const cutoff = new Date(Date.now() - 30 * 86400000);

  rows_(WAIT).forEach(r => {
    if (pick && !pick[r['치료영역']]) return;
    const key = String(r['이용인번호']).trim();
    const m = master[key]; if (!m) return;
    const al = ageAlertFor_(m['생년월일'], r['치료영역']);

    if (r['대기상태'] === '대기' && al && al.버킷) {
      upcoming.push({
        대기ID: r['대기ID'], 이용인번호: key, 이름: m['이름'],
        생년월일: ymd_(m['생년월일']), 연령: calcAge_(m['생년월일']),
        핸드폰: m['핸드폰'] || '', 장애유형: m['장애유형'] || '',
        치료영역: r['치료영역'], 제한나이: al.제한나이, 제한도래일: al.제한도래일,
        남은개월: al.남은일수 < 0 ? ('경과 ' + Math.abs(al.남은개월) + '개월') : (al.남은개월 + '개월'),
        버킷: al.버킷, 대기일자: ymd_(r['대기일자']),
      });
    } else if (r['대기상태'] === '연령초과' && String(r['상태변경자']).indexOf('SYSTEM') === 0
      && r['상태변경일시'] && new Date(r['상태변경일시']) >= cutoff) {
      expired.push({
        대기ID: r['대기ID'], 이용인번호: key, 이름: m['이름'],
        생년월일: ymd_(m['생년월일']), 연령: calcAge_(m['생년월일']),
        치료영역: r['치료영역'], 제한나이: al ? al.제한나이 : (AGE_LIMIT[r['치료영역']] || ''),
        제한도래일: al ? al.제한도래일 : '', 전환일시: ymd_(r['상태변경일시']),
      });
    }
  });
  upcoming.sort((a, b) => (order[a.버킷] - order[b.버킷]) || a.제한도래일.localeCompare(b.제한도래일));
  expired.sort((a, b) => b.전환일시.localeCompare(a.전환일시));
  return { upcoming: upcoming, expired: expired };
}

// 연령 분포 구간
const AGE_BINS = [
  { label: '~6세', lo: 0, hi: 6 },
  { label: '7~9', lo: 7, hi: 9 },
  { label: '10~12', lo: 10, hi: 12 },
  { label: '13~15', lo: 13, hi: 15 },
  { label: '16~18', lo: 16, hi: 18 },
  { label: '19세+', lo: 19, hi: 999 },
];

// 영역별 통계: 총원 / 성비 / 연령분포 / 연령제한 임박 명단
//   p.areas (선택) : 이 영역들만
function api_areaStats(p) {
  requireStaff_();
  lazyExpire_();
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);

  let areas = (p && p.areas && p.areas.length) ? p.areas.filter(a => AREAS.indexOf(a) !== -1) : AREAS.slice();
  if (!areas.length) areas = AREAS.slice();

  const out = {};
  areas.forEach(a => out[a] = {
    total: 0, sex: { 남: 0, 여: 0, 기타: 0 },
    bins: AGE_BINS.map(b => ({ label: b.label, count: 0 })),
    _dis: {}, disList: [],
    level: { '심한': 0, '심하지 않은': 0, '(미기재)': 0 },
    benefit: { '유': 0, '무': 0, '(미기재)': 0 },
    nearLimit: [], hasLimit: AGE_LIMIT[a] != null, limit: AGE_LIMIT[a] || null,
  });

  rows_(WAIT).forEach(r => {
    if (r['대기상태'] !== '대기') return;
    const area = r['치료영역']; if (!out[area]) return;
    const m = master[String(r['이용인번호']).trim()]; if (!m) return;
    const s = out[area];
    s.total++;
    const sex = String(m['성별'] || '').trim();
    if (sex === '남') s.sex.남++; else if (sex === '여') s.sex.여++; else s.sex.기타++;
    const dt = String(m['장애유형'] || '').trim() || '(미기재)';
    if (dt === '중복장애') {
      const ju = String(m['주장애'] || '').trim(), bu = String(m['부장애'] || '').trim();
      if (ju) s._dis[ju] = (s._dis[ju] || 0) + 1;
      if (bu) s._dis[bu] = (s._dis[bu] || 0) + 1;
      if (!ju && !bu) s._dis['중복장애'] = (s._dis['중복장애'] || 0) + 1;
      s.dupCount = (s.dupCount || 0) + 1;
    } else {
      s._dis[dt] = (s._dis[dt] || 0) + 1;
    }
    const lv = String(m['장애정도'] || '').trim();
    s.level[DIS_LEVELS.indexOf(lv) !== -1 ? lv : '(미기재)']++;
    const bn = String(m['수급유무'] || '').trim();
    s.benefit[BENEFITS.indexOf(bn) !== -1 ? bn : '(미기재)']++;
    const age = calcAge_(m['생년월일']);
    if (age !== '') {
      for (let i = 0; i < AGE_BINS.length; i++) {
        if (age >= AGE_BINS[i].lo && age <= AGE_BINS[i].hi) { s.bins[i].count++; break; }
      }
    }
    const al = ageAlertFor_(m['생년월일'], area);
    if (al && al.버킷) {
      s.nearLimit.push({
        이름: m['이름'], 이용인번호: String(r['이용인번호']).trim(),
        생년월일: ymd_(m['생년월일']), 연령: age, 핸드폰: m['핸드폰'] || '', 장애유형: dt === '(미기재)' ? '' : dt,
        버킷: al.버킷, 제한도래일: al.제한도래일,
      });
    }
  });
  const order = { '초과': 0, 'D-1개월': 1, 'D-3개월': 2, 'D-1년': 3, 'D-2년': 4 };
  areas.forEach(a => {
    const s = out[a];
    s.nearLimit.sort((x, y) => (order[x.버킷] - order[y.버킷]) || x.제한도래일.localeCompare(y.제한도래일));
    s.disList = Object.keys(s._dis).map(k => ({ label: k, count: s._dis[k] })).sort((x, y) => y.count - x.count);
    delete s._dis;
  });
  return { areas: areas, bins: AGE_BINS.map(b => b.label), stats: out };
}

function api_changeStatus(p) {
  requireStaff_();
  const id = String(p.대기ID || '').trim();
  const st = String(p.대기상태 || '').trim();
  if (STATUSES.indexOf(st) === -1) throw new Error('상태 값이 올바르지 않습니다.');
  const wSh = getSS_().getSheetByName(WAIT);
  const hit = rows_(WAIT).find(r => r['대기ID'] === id);
  if (!hit) throw new Error('대기건을 찾을 수 없습니다: ' + id);
  const idxStatus = WAIT_COLS.indexOf('대기상태') + 1;
  const idxWhen = WAIT_COLS.indexOf('상태변경일시') + 1;
  const idxWho = WAIT_COLS.indexOf('상태변경자') + 1;
  // 종결 + 재대기: 같은 영역에 새 '대기' 행을 재대기로 추가 (대기일자 = 적은 재대기 날짜)
  let rewait = null;
  if (st === '종결' && p.재대기) {
    const rd = ymd_(p.재대기일자 || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rd)) throw new Error('재대기 날짜를 YYYY-MM-DD 로 입력하세요.');
    const iyongin = String(hit['이용인번호']).trim(), area = hit['치료영역'];
    const open = rows_(WAIT).some(r => String(r['이용인번호']).trim() === iyongin && r['치료영역'] === area && r['대기상태'] === '대기');
    if (open) throw new Error('이 영역에 이미 대기 중인 건이 있어 재대기를 추가하지 않았습니다. (상태도 바꾸지 않았습니다)');
    rewait = { 대기ID: nextSeq_(), 대기일자: rd, 이용인번호: iyongin, area: area };
  }
  wSh.getRange(hit._row, idxStatus).setValue(st);
  wSh.getRange(hit._row, idxWhen).setValue(new Date());
  wSh.getRange(hit._row, idxWho).setValue(me_());
  log_('status', id + ' → ' + st + ' (' + hit['이용인번호'] + '/' + hit['치료영역'] + ')');
  if (rewait) {
    wSh.appendRow(['', rewait.대기ID, rewait.이용인번호, rewait.area, rewait.대기일자, '대기', '재대기',
      '', '종결 후 재대기 (이전 대기ID ' + id + ')', new Date(), me_(), '', '', '']);
    renumber_(wSh);
    log_('rewait', id + ' 종결 → 재대기 ' + rewait.대기ID + ' (' + rewait.이용인번호 + '/' + rewait.area + ', ' + rewait.대기일자 + ')');
  }
  return { ok: true, rewait: rewait ? rewait.대기ID : '' };
}

// 사회진단 입력/수정 (담당자용): 기존 이용인의 사회진단일·메모를 갱신한다. 사람 단위(이용인마스터) 필드라
// 그 사람의 모든 치료영역 대기건에 공통 반영된다. 마스터에 없는 이용인번호면 오류.
function api_updateSadan(p) {
  requireStaff_();
  const iyongin = String(p && p.이용인번호 || '').trim();
  const date = p && p.사회진단일 ? ymd_(p.사회진단일) : '';
  if (!iyongin) throw new Error('이용인번호가 필요합니다.');
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('사회진단일 형식이 올바르지 않습니다 (YYYY-MM-DD).');
  const mSh = getSS_().getSheetByName(MASTER);
  const hit = rows_(MASTER).find(r => String(r['이용인번호']).trim() === iyongin);
  if (!hit) throw new Error('마스터에 없는 이용인번호입니다: ' + iyongin);
  const idxDate = MASTER_COLS.indexOf('사회진단일') + 1;
  const idxMemo = MASTER_COLS.indexOf('사회진단메모') + 1;
  const idxUpd = MASTER_COLS.indexOf('수정일시') + 1;
  mSh.getRange(hit._row, idxDate).setValue(date);
  mSh.getRange(hit._row, idxMemo).setValue(String(p.사회진단메모 || ''));
  mSh.getRange(hit._row, idxUpd).setValue(new Date());
  log_('sadan', iyongin + ' 사회진단 입력/수정: ' + date);
  return { ok: true };
}

// 대기 연장: 그 대기건을 해당 영역 맨 뒤로 보낸다(대기일자·등록일시를 오늘로 갱신). 새 행 안 만듦.
/** 검색 화면에서 기존 이용인에게 치료영역 대기 추가 (2026-11-16). 기본정보(마스터)는 건드리지 않는다. */
function api_addAreas(p) {
  requireStaff_();
  const iyongin = String(p && p.이용인번호 || '').trim();
  const writer = String(p && p.입력자 || '').trim().slice(0, 20);
  const areas = (p && p.영역 || []).filter(a => AREAS.indexOf(a) !== -1);
  const waitDate = ymd_(p && p.대기일자);
  if (!iyongin) throw new Error('이용인번호가 없습니다.');
  if (!writer) throw new Error('입력자(직원 이름)를 입력하세요.');
  if (!areas.length) throw new Error('추가할 치료영역을 1개 이상 선택하세요.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(waitDate)) throw new Error('대기일자 형식이 올바르지 않습니다 (YYYY-MM-DD).');
  const mHit = rows_(MASTER).find(r => String(r['이용인번호']).trim() === iyongin);
  if (!mHit) throw new Error('이용인마스터에서 이 번호를 찾지 못했습니다: ' + iyongin);
  const wSh = getSS_().getSheetByName(WAIT);
  const openByArea = {};
  rows_(WAIT).forEach(r => {
    if (String(r['이용인번호']).trim() === iyongin && r['대기상태'] === '대기') openByArea[r['치료영역']] = true;
  });
  const now = new Date(), added = [], skipped = [];
  areas.forEach(area => {
    if (openByArea[area]) { skipped.push(area); return; }
    wSh.appendRow(['', nextSeq_(), iyongin, area, waitDate, '대기', p.재대기 ? '재대기' : '신규',
      String(p.상담내용 || ''), String(p.비고 || ''), now, writer + ' (' + me_() + ')', '', '', '']);
    added.push(area);
  });
  if (added.length) renumber_(wSh);
  // 오전가능 처리 (마스터 필드, 사람 단위)
  if (added.length > 0 && (p.오전가능 === true || p.오전가능 === false)) {
    const want = p.오전가능 ? '가능' : '';
    if (String(mHit['오전가능'] || '') !== want) {
      const mSh = getSS_().getSheetByName(MASTER);
      mSh.getRange(mHit._row, MASTER_COLS.indexOf('오전가능') + 1).setValue(want);
      mSh.getRange(mHit._row, MASTER_COLS.indexOf('수정일시') + 1).setValue(new Date());
      log_('am', iyongin + ' 오전치료 ' + (want || '해제') + ' (대기추가)');
    }
  }
  log_('addArea', iyongin + ' / 입력자:' + writer + ' / 추가:[' + added.join(',') + '] 생략:[' + skipped.join(',') + ']');
  return { added: added, skipped: skipped };
}

function api_extendWait(p) {
  requireStaff_();
  const id = String(p && p.대기ID || '').trim();
  if (!id) throw new Error('대기ID가 필요합니다.');
  const wSh = getSS_().getSheetByName(WAIT);
  const hit = rows_(WAIT).find(r => r['대기ID'] === id);
  if (!hit) throw new Error('대기건을 찾을 수 없습니다: ' + id);
  if (hit['대기상태'] !== '대기') throw new Error('대기 상태인 건만 연장할 수 있습니다. (현재: ' + hit['대기상태'] + ')');
  const now = new Date();
  const today = Utilities.formatDate(now, 'Asia/Seoul', 'yyyy-MM-dd');
  const cWdate = WAIT_COLS.indexOf('대기일자') + 1;
  const cReq = WAIT_COLS.indexOf('재대기여부') + 1;
  const cReg = WAIT_COLS.indexOf('등록일시') + 1;
  const cWhen = WAIT_COLS.indexOf('상태변경일시') + 1;
  const cWho = WAIT_COLS.indexOf('상태변경자') + 1;
  wSh.getRange(hit._row, cWdate).setValue(today);
  wSh.getRange(hit._row, cReg).setValue(now);
  wSh.getRange(hit._row, cReq).setValue('재대기(연장)');
  wSh.getRange(hit._row, cWhen).setValue(now);
  wSh.getRange(hit._row, cWho).setValue(me_());
  if (ymd_(hit['순번기준일'])) wSh.getRange(hit._row, WAIT_COLS.indexOf('순번기준일') + 1).setValue('');  // 가져온 순서값이 있으면 지워야 실제로 맨 뒤로 간다
  log_('extend', id + ' 대기연장 → ' + today + ' (' + hit['이용인번호'] + '/' + hit['치료영역'] + ')');
  return { ok: true, 대기일자: today };
}

// 대기건 수정 (2026-11-11): 대기일자·재대기여부·비고. 대기일자를 바꾸면 순번이 새 날짜 기준으로 다시 매겨진다.
function api_updateWait(p) {
  requireStaff_();
  const id = String(p && p.대기ID || '').trim();
  if (!id) throw new Error('대기ID가 필요합니다.');
  const wdate = ymd_(p.대기일자);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(wdate)) throw new Error('대기일자를 YYYY-MM-DD 로 입력하세요.');
  const re = String(p.재대기여부 || '').trim();
  if (['신규', '재대기'].indexOf(re) === -1 && re.indexOf('재대기') !== 0) throw new Error('재대기 여부 값이 올바르지 않습니다.');
  const note = String(p.비고 == null ? '' : p.비고).trim().slice(0, 500);
  const wSh = getSS_().getSheetByName(WAIT);
  const hit = rows_(WAIT).find(r => r['대기ID'] === id);
  if (!hit) throw new Error('대기건을 찾을 수 없습니다: ' + id);
  const before = [ymd_(hit['대기일자']), hit['재대기여부'] || '', hit['비고'] || ''];
  const changes = [];
  if (before[0] !== wdate) {
    wSh.getRange(hit._row, WAIT_COLS.indexOf('대기일자') + 1).setValue(wdate);
    if (ymd_(hit['순번기준일'])) wSh.getRange(hit._row, WAIT_COLS.indexOf('순번기준일') + 1).setValue('');
    changes.push('대기일자 ' + before[0] + '→' + wdate);
  }
  if (before[1] !== re) { wSh.getRange(hit._row, WAIT_COLS.indexOf('재대기여부') + 1).setValue(re); changes.push('재대기여부 ' + before[1] + '→' + re); }
  if (String(before[2]) !== note) { wSh.getRange(hit._row, WAIT_COLS.indexOf('비고') + 1).setValue(note); changes.push('비고 수정'); }
  if (!changes.length) return { ok: true, changed: 0 };
  log_('editwait', id + ' ' + changes.join(', ') + ' (' + hit['이용인번호'] + '/' + hit['치료영역'] + ')');
  return { ok: true, changed: changes.length };
}

// 상담내용 전체 수정 (2026-11-11): 잘못 쓴 줄 고치기·지우기. 이전 내용은 로그에 남긴다.
function api_setConsult(p) {
  requireStaff_();
  const id = String(p && p.대기ID || '').trim();
  if (!id) throw new Error('대기ID가 필요합니다.');
  const next = String(p.상담내용 == null ? '' : p.상담내용).replace(/\s+$/, '');
  const wSh = getSS_().getSheetByName(WAIT);
  const hit = rows_(WAIT).find(r => r['대기ID'] === id);
  if (!hit) throw new Error('대기건을 찾을 수 없습니다: ' + id);
  const prev = String(hit['상담내용'] == null ? '' : hit['상담내용']).replace(/\s+$/, '');
  if (prev === next) return { ok: true, changed: 0 };
  wSh.getRange(hit._row, WAIT_COLS.indexOf('상담내용') + 1).setValue(next);
  log_('editconsult', id + ' 상담내용 수정 (' + hit['이용인번호'] + '/' + hit['치료영역'] + ') 이전: ' + prev.slice(0, 1000));
  return { ok: true, changed: 1 };
}

// 상담내용 이어쓰기: 기존 상담내용 뒤에 "YYYY-MM-DD 내용 (작성자)" 한 줄을 추가한다. 덮어쓰지 않음.
function api_appendConsult(p) {
  requireStaff_();
  const id = String(p && p.대기ID || '').trim();
  const date = ymd_(p && p.날짜);
  const content = String(p && p.내용 || '').trim();
  if (!id) throw new Error('대기ID가 필요합니다.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('날짜 형식이 올바르지 않습니다 (YYYY-MM-DD).');
  if (!content) throw new Error('상담 내용을 입력하세요.');
  const wSh = getSS_().getSheetByName(WAIT);
  const hit = rows_(WAIT).find(r => r['대기ID'] === id);
  if (!hit) throw new Error('대기건을 찾을 수 없습니다: ' + id);
  const col = WAIT_COLS.indexOf('상담내용') + 1;
  const prev = String(hit['상담내용'] == null ? '' : hit['상담내용']).replace(/\s+$/, '');
  const line = date + ' ' + content + ' (' + (me_() || '작성자미상') + ')';
  const next = prev ? (prev + '\n' + line) : line;
  wSh.getRange(hit._row, col).setValue(next);
  // 상담하면서 오전치료 가능 여부도 확인한다(이용인마스터 값, 모든 영역 공통). 바뀐 경우에만 쓴다.
  if (p.오전가능 === true || p.오전가능 === false) {
    const iy = String(hit['이용인번호']).trim();
    const m = rows_(MASTER).find(r => String(r['이용인번호']).trim() === iy);
    const want = p.오전가능 ? '가능' : '';
    if (m && String(m['오전가능'] || '') !== want) {
      const mSh = getSS_().getSheetByName(MASTER);
      mSh.getRange(m._row, MASTER_COLS.indexOf('오전가능') + 1).setValue(want);
      mSh.getRange(m._row, MASTER_COLS.indexOf('수정일시') + 1).setValue(new Date());
      log_('am', iy + ' 오전치료 ' + (want || '해제') + ' (상담 중)');
    }
  }
  log_('consult', id + ' 상담추가 ' + date + ': ' + content.slice(0, 50) + ' (' + hit['이용인번호'] + '/' + hit['치료영역'] + ')');
  return { ok: true, 상담내용: next };
}

// ============================================================
// 연령초과 자동 전환
// ============================================================
// 오늘 기준 제한도래일을 지난 '대기' 행을 '연령초과' 로 바꾼다. 바뀐 건수 반환. (일괄 쓰기)
function expireOverAgeRows_() {
  const ss = getSS_();
  const wSh = ss.getSheetByName(WAIT);
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r['생년월일']);

  const cStatus = WAIT_COLS.indexOf('대기상태') + 1;
  const cWhen = WAIT_COLS.indexOf('상태변경일시') + 1;
  const nRows = wSh.getLastRow() - 1;
  if (nRows <= 0) { PROP.setProperty(KEY_LAST_EXPIRE, Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd')); return 0; }

  // 필요한 열만 읽어 메모리에서 수정한 뒤 한 번에 쓴다
  const stCol = wSh.getRange(2, cStatus, nRows, 1).getValues();
  const whenCol = wSh.getRange(2, cWhen, nRows, 1).getValues();
  const whoCol = wSh.getRange(2, cWhen + 1, nRows, 1).getValues();
  const areaCol = wSh.getRange(2, WAIT_COLS.indexOf('치료영역') + 1, nRows, 1).getValues();
  const noCol = wSh.getRange(2, WAIT_COLS.indexOf('이용인번호') + 1, nRows, 1).getValues();
  const idCol = wSh.getRange(2, WAIT_COLS.indexOf('대기ID') + 1, nRows, 1).getValues();

  const now = new Date();
  let n = 0;
  const logs = [];
  for (let i = 0; i < nRows; i++) {
    if (stCol[i][0] !== '대기') continue;
    const al = ageAlertFor_(master[String(noCol[i][0]).trim()], areaCol[i][0]);
    if (!al || al.남은일수 > 0) continue;
    stCol[i][0] = '연령초과';
    whenCol[i][0] = now;
    whoCol[i][0] = 'SYSTEM(연령초과)';
    logs.push([now, 'SYSTEM', 'expire', idCol[i][0] + ' → 연령초과 (' + noCol[i][0] + '/' + areaCol[i][0] + ', 도래 ' + al.제한도래일 + ')']);
    n++;
  }
  if (n) {
    wSh.getRange(2, cStatus, nRows, 1).setValues(stCol);
    wSh.getRange(2, cWhen, nRows, 1).setValues(whenCol);
    wSh.getRange(2, cWhen + 1, nRows, 1).setValues(whoCol);
    const lg = ss.getSheetByName(LOG);
    lg.getRange(lg.getLastRow() + 1, 1, logs.length, LOG_COLS.length).setValues(logs);
  }
  PROP.setProperty(KEY_LAST_EXPIRE, Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd'));
  return n;
}

// 조회 시 하루 1회만 실행 (같은 날 이미 돌았으면 건너뜀). 실패해도 조회는 계속.
function lazyExpire_() {
  try {
    const todayYmd = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    if (PROP.getProperty(KEY_LAST_EXPIRE) === todayYmd) return;
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) return;
    try {
      if (PROP.getProperty(KEY_LAST_EXPIRE) === todayYmd) return;
      expireOverAgeRows_();
    } finally { lock.releaseLock(); }
    try { archiveLogIfNeeded_(); } catch (e) { /* 아카이브 실패는 무시 */ }
  } catch (e) { /* 무시 */ }
}

// 매일 트리거 진입점. SMS 발송을 먼저 처리한 뒤 연령초과 전환한다 — 순서를 바꾸면 '초과'(당일)
// 마일스톤 문자가 상태전환 이후라 '대기' 상태가 아니게 되어 누락된다.
function dailyAgeExpire() {
  try { rosterSyncHourly(); } catch (e) { log_('rosterSync', '일일 연동 확인 오류: ' + e); }  // RosterSync.js (매시간 트리거가 없을 때 대비)
  let smsSent = 0;
  try { smsSent = sendAgeAlertSms_().sent; } catch (e) { log_('sms', 'sendAgeAlertSms_ 오류: ' + e); }
  const n = expireOverAgeRows_();
  log_('dailyAgeExpire', n + '건 연령초과 전환, SMS ' + smsSent + '건 발송');
  try { archiveLogIfNeeded_(); } catch (e) { /* 아카이브 실패는 무시 */ }
}

// ============================================================
// 연령 도래 SMS 발송 (퐁당넷 Pongdang.net)
// ============================================================
// 마일스톤은 ageAlertFor_() 의 버킷(D-2년/D-1년/D-3개월/D-1개월/초과)을 그대로 쓴다.
// 발송이력 시트에 (대기ID, 마일스톤) 조합이 없으면 그 시점 문자를 보내고 이력에 기록 —
// 트리거가 하루 이틀 못 돌아도 다음 실행 때 같은 버킷 범위 안이면 그대로 잡혀서 자동으로 따라잡는다.
// 관리자가 setSmsCredentials() 로 인증정보를 넣기 전에는 아무것도 보내지 않고 조용히 건너뛴다.
function sendAgeAlertSms_() {
  const pid = PROP.getProperty(KEY_SMS_ID);
  const pcode = PROP.getProperty(KEY_SMS_CODE);
  const returnTel = PROP.getProperty(KEY_SMS_RETURNTEL);
  if (!pid || !pcode || !returnTel) {
    log_('sms', 'SMS 인증정보 미설정(setSmsCredentials 필요) - 발송 건너뜀');
    return { sent: 0 };
  }
  const master = {};
  rows_(MASTER).forEach(r => master[String(r['이용인번호']).trim()] = r);

  const logSh = getSendLogSheet_();
  const sentSet = {};
  rows_(SEND_LOG).forEach(r => { sentSet[r['대기ID'] + '|' + r['마일스톤']] = true; });

  let sent = 0;
  rows_(WAIT).forEach(r => {
    if (r['대기상태'] !== '대기') return;
    const area = r['치료영역'];
    if (AGE_LIMIT[area] == null) return;
    const m = master[String(r['이용인번호']).trim()];
    if (!m) return;
    const al = ageAlertFor_(m['생년월일'], area);
    if (!al || !al.버킷) return;
    const key = r['대기ID'] + '|' + al.버킷;
    if (sentSet[key]) return;
    const phone = m['핸드폰'];
    if (!phone) {
      log_('sms', r['대기ID'] + ' 핸드폰번호 없음 - ' + al.버킷 + ' 발송 불가');
      return;
    }
    const msg = renderSmsTemplate_(al.버킷, m['이름'], area, getAreaPhone_(area));
    const results = sendSmsMaybeSplit_(pid, pcode, returnTel, phone, msg);
    const codes = results.map(x => x.code).join(',');
    logSh.appendRow(['', r['대기ID'], al.버킷, phone, new Date(), codes, String(r['이용인번호']).trim(), area]);
    log_('sms', r['대기ID'] + ' ' + al.버킷 + ' → ' + codes + ' (' + phone + ', ' + results.length + '건 발송)');
    if (results.every(x => x.code === 'S')) sent++;
  });
  return { sent: sent };
}

// 템플릿의 {이름}/{영역}/{기간}/{전화} 치환만 한다. 90byte 초과 여부·분할은 sendSmsMaybeSplit_ 이 처리.
function renderSmsTemplate_(bucket, name, area, phone) {
  return SMS_TEMPLATES[bucket]
    .replace('{이름}', name || '')
    .replace('{영역}', area)
    .replace('{기간}', BUCKET_PERIOD[bucket] || '')
    .replace('{전화}', phone || '(문의처 미설정 - setAreaPhones 필요)');
}

// 치료영역별 문의 전화번호 저장. 예: setAreaPhones({작업:'031-000-0000', 놀이:'031-000-0000', 언어:'031-270-0225'})
// - 연령제한 있는 3개 영역만 필요 (2026-11-04 감각통합·스마트시지각은 작업으로 통합).
function setAreaPhones(map) {
  PROP.setProperty(KEY_SMS_AREA_PHONES, JSON.stringify(map || {}));
  return '저장 완료: ' + JSON.stringify(map);
}
function getAreaPhone_(area) {
  try {
    const map = JSON.parse(PROP.getProperty(KEY_SMS_AREA_PHONES) || '{}');
    return map[area] || '';
  } catch (e) { return ''; }
}

// 퐁당넷이 실제로 세는 바이트 수: UTF-8이 아니라 EUC-KR 기준(한글 등 비ASCII 2byte, ASCII 1byte),
// 그리고 줄바꿈(\n)은 CRLF 취급으로 2byte. 실측(사용자가 퐁당넷 화면에서 직접 확인한 86/90byte)으로 검증된 공식.
// Utilities.newBlob().getBytes()(UTF-8, 한글 3byte)로 계산하면 실제보다 더 짧게 잘라 불필요하게 여러 통으로
// 나뉘므로 반드시 이 함수를 써야 한다.
function pongdangByteLen_(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) n += 2;        // \n -> CRLF
    else if (c < 128) n += 1;    // ASCII
    else n += 2;                 // 한글 등 비ASCII (EUC-KR 2byte 기준)
  }
  return n;
}

// 90byte(퐁당넷 일반 SMS 한도)를 넘으면 여러 건으로 나눠 순서대로(동기 호출이라 도착순서도 사실상 보장) 발송한다.
// 표시(1/2 등) 없이 그대로 이어붙여 보낸다 - 바이트를 아끼기 위함. 나눠 보내는 건 사이 시간이 매우 짧아
// 뒤바뀌어 도착할 위험은 낮지만 0은 아님 — 문구 앞뒤가 이어지게 자연스럽게 잘리도록 문구를 짤 것.
function sendSmsMaybeSplit_(pid, pcode, returnTel, phone, msg, maxBytes) {
  maxBytes = maxBytes || 90;
  if (pongdangByteLen_(msg) <= maxBytes) {
    return [sendSms_(pid, pcode, returnTel, phone, msg)];
  }
  const chunks = splitForSms_(msg, maxBytes);
  return chunks.map(c => sendSms_(pid, pcode, returnTel, phone, c));
}

// msg 를 퐁당넷 바이트 기준 maxBytes 이하 조각들로, 글자 경계를 지켜서(한글 깨짐 방지) 나눈다.
function splitForSms_(msg, maxBytes) {
  if (pongdangByteLen_(msg) <= maxBytes) return [msg];
  let lo = 0, hi = msg.length, best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (pongdangByteLen_(msg.slice(0, mid)) <= maxBytes) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (best <= 0) best = 1; // 극단적으로 작은 maxBytes 방지용 안전장치
  return [msg.slice(0, best)].concat(splitForSms_(msg.slice(best), maxBytes));
}

// 퐁당넷 sendsms.aspx 호출. 브라우저 폼 제출용 API라 결과를 returnURL/FaildURL 리다이렉트의
// 쿼리스트링(R_CODE)으로 돌려준다 — followRedirects:false 로 실제 이동하지 않고 Location 헤더만 읽는다.
// returnURL/FaildURL 은 실재하는 페이지일 필요 없음(리다이렉트를 따라가지 않으므로).
// 결과코드: S=발송완료(성공), C=캐쉬부족, M=회원정보에러, P=발신번호미인증, D=수신번호세미콜론누락,
//           O=수신번호개수초과, K=발신번호에러, N=필수항목에러, E=메시지바이트초과, T=TIME형식에러.
function sendSms_(pid, pcode, returnTel, sendTel, msg) {
  const payload = {
    P_ID: pid, P_CODE: pcode,
    returnURL: 'https://sujiable.or.kr/sms-ok', FaildURL: 'https://sujiable.or.kr/sms-fail',
    P_TYPE: 'N',
    P_RETURNTEL: returnTel,
    P_SENDTEL: sendTel,
    P_MSG: msg,
  };
  try {
    const resp = UrlFetchApp.fetch(SMS_ENDPOINT, { method: 'post', payload: payload, followRedirects: false, muteHttpExceptions: true });
    const headers = resp.getAllHeaders();
    const loc = headers['Location'] || headers['location'] || '';
    const m = /R_CODE=([A-Za-z])/.exec(String(loc));
    return { code: m ? m[1] : ('HTTP' + resp.getResponseCode()), raw: String(loc) };
  } catch (e) {
    return { code: 'ERR', raw: String(e) };
  }
}

// '발송이력' 시트 반환(없으면 헤더 포함해 생성).
function getSendLogSheet_() {
  const ss = getSS_();
  let sh = ss.getSheetByName(SEND_LOG);
  if (!sh) {
    sh = ss.insertSheet(SEND_LOG);
    sh.getRange(1, 1, 1, SEND_LOG_COLS.length).setValues([SEND_LOG_COLS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

// 최초 1회(관리자, 편집기에서 직접 실행): 퐁당넷 인증정보 저장. www.pongdang.net 가입 ID/코드,
// 그리고 회신번호(수신자에게 발신자로 표시될 번호, 복지관 대표번호 등)를 넣는다.
function setSmsCredentials(pId, pCode, returnTel) {
  PROP.setProperty(KEY_SMS_ID, String(pId || ''));
  PROP.setProperty(KEY_SMS_CODE, String(pCode || ''));
  PROP.setProperty(KEY_SMS_RETURNTEL, String(returnTel || ''));
  return '저장 완료. 이제 testSendSms() 로 테스트 발송해보세요.';
}

// 편집기에서 직접 실행하는 테스트 발송. 예: testSendSms('01012345678', '테스트 문자입니다')
function testSendSms(phone, msg) {
  const pid = PROP.getProperty(KEY_SMS_ID), pcode = PROP.getProperty(KEY_SMS_CODE), returnTel = PROP.getProperty(KEY_SMS_RETURNTEL);
  if (!pid || !pcode || !returnTel) throw new Error('setSmsCredentials() 를 먼저 실행하세요.');
  const results = sendSmsMaybeSplit_(pid, pcode, returnTel, phone, msg || renderSmsTemplate_('D-2년', '테스트', '언어', getAreaPhone_('언어')));
  Logger.log(JSON.stringify(results, null, 2));
  return results;
}

// 로그가 LOG_MAX_ROWS 를 넘으면 오래된 행을 별도 아카이브 스프레드시트로 옮기고 원본에서 삭제.
// 원본에는 최근 LOG_KEEP_ROWS 행만 남긴다. 반환: 이관한 행수(0 = 이관 안 함).
function archiveLogIfNeeded_() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;
  try {
    const src = getSS_().getSheetByName(LOG);
    const dataRows = src.getLastRow() - 1;                 // 헤더 제외
    if (dataRows <= LOG_MAX_ROWS) return 0;
    const moveN = dataRows - LOG_KEEP_ROWS;                // 오래된 것부터 이만큼 이관
    const block = src.getRange(2, 1, moveN, LOG_COLS.length).getValues();

    const arc = getLogArchiveSheet_();
    arc.getRange(arc.getLastRow() + 1, 1, moveN, LOG_COLS.length).setValues(block);
    SpreadsheetApp.flush();

    src.deleteRows(2, moveN);
    log_('archive', moveN + '행 이관 (남은 로그 ' + LOG_KEEP_ROWS + '행) → ' + PROP.getProperty(KEY_LOG_ARCHIVE));
    return moveN;
  } finally {
    lock.releaseLock();
  }
}

// 아카이브 스프레드시트의 '로그' 시트를 반환(없으면 생성). ID 는 스크립트 속성에 저장.
function getLogArchiveSheet_() {
  let id = PROP.getProperty(KEY_LOG_ARCHIVE);
  let ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('치료대기_로그아카이브');
    PROP.setProperty(KEY_LOG_ARCHIVE, ss.getId());
  }
  let sh = ss.getSheetByName(LOG);
  if (!sh) {
    sh = ss.getSheets()[0];
    sh.setName(LOG);
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, LOG_COLS.length).setValues([LOG_COLS]);
    sh.setFrozenRows(1);
  }
  return sh;
}

// 수동 실행용: 임계값과 무관하게 지금 아카이브 점검을 돌린다.
function archiveLogNow() {
  const n = archiveLogIfNeeded_();
  return n ? (n + '행 이관 완료') : ('이관 조건(로그 ' + LOG_MAX_ROWS + '행 초과) 미달 - 변경 없음');
}

// 최초 1회 실행: 매일 07:00(KST) 연령초과 자동전환 트리거 설치
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === 'dailyAgeExpire') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyAgeExpire').timeBased().everyDays(1).atHour(7).create();
  log_('installTriggers', 'dailyAgeExpire 매일 07시 트리거 설치');
  return '설치 완료: 매일 07시 연령초과 자동전환';
}

// ============================================================
// 기존 대기자명단 일괄 가져오기
// ============================================================
// 주간이용센터 대기자 명단 가져오기 (이름+생년월일로 이용인 마스터에서 이용인번호 자동 매칭)
// sourceId: 이름·생년월일만 있는 구글시트 파일 ID
function api_importJugan(p) {
  requireAdmin_();
  const sourceId = String(p && p.sourceId || '').trim();
  if (!sourceId) throw new Error('파일 ID를 입력하세요.');

  let src;
  try { src = SpreadsheetApp.openById(sourceId); }
  catch (e) { throw new Error('파일을 열 수 없습니다. ID/공유 권한 확인: ' + e.message); }

  const autoReg = !!(p && p.autoRegister);  // 미등록자 임시번호 자동 부여 옵션
  const doReset = !!(p && p.reset);         // 기존 주간이용센터 대기자 취소 후 재등록

  // 이용인 마스터 → 이름+생년월일 키로 이용인번호 조회
  const masterByNameDob = {};
  let maxTmpSeq = 0;
  rows_(MASTER).forEach(r => {
    const key = String(r['이름']).trim() + '|' + ymd_(r['생년월일']);
    if (!masterByNameDob[key]) masterByNameDob[key] = String(r['이용인번호']).trim();
    // 0000-NNN 임시번호 최대값 추적
    const m = String(r['이용인번호']).match(/^0000-(\d{3})$/);
    if (m) maxTmpSeq = Math.max(maxTmpSeq, parseInt(m[1], 10));
  });

  // 현재 주간이용센터 대기 중인 이용인번호 목록
  const waitingSet = new Set();
  rows_(WAIT).forEach(r => {
    if (r['치료영역'] === '주간이용센터' && r['대기상태'] === '대기')
      waitingSet.add(String(r['이용인번호']).trim());
  });

  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  alignColumns_(wSh, WAIT_COLS);

  // reset: 기존 주간이용센터 대기 행을 모두 취소로 변경
  if (doReset) {
    const nW = Math.max(wSh.getLastRow() - 1, 0);
    if (nW > 0) {
      const wVals = wSh.getRange(2, 1, nW, WAIT_COLS.length).getValues();
      const cArea = WAIT_COLS.indexOf('치료영역');
      const cStat = WAIT_COLS.indexOf('대기상태');
      wVals.forEach((row, i) => {
        if (row[cArea] === '주간이용센터' && row[cStat] === '대기')
          wSh.getRange(i + 2, cStat + 1).setValue('취소');
      });
    }
    waitingSet.clear();
  }

  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  const now = new Date();
  const rankDate_ = (n) => {
    const d = new Date(2000, 0, 1);
    d.setDate(d.getDate() + (n - 1));
    return Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd');
  };

  const findCol = (head, names) => {
    for (let i = 0; i < head.length; i++) {
      const h = String(head[i] || '').replace(/\s+/g, ' ').trim();
      for (const n of names) if (h === n || h.indexOf(n) === 0) return i;
    }
    return -1;
  };

  const added = [], alreadyWaiting = [], notFound = [], skipped = [];

  src.getSheets().forEach(sh => {
    const nm = sh.getName();
    if (/삭제자|확인완료/.test(nm)) return;
    const vals = sh.getDataRange().getValues();
    if (vals.length < 2) return;
    const head = vals[0];
    const ci = {
      name: findCol(head, ['이름', '성명']),
      dob:  findCol(head, ['생년월일', '생년 월일']),
      rank: findCol(head, ['순번', '대기순번', '번호', 'No', '연번']),
    };
    if (ci.name === -1 || ci.dob === -1) {
      skipped.push({ 시트: nm, 사유: '이름/생년월일 헤더를 못 찾음' });
      return;
    }
    for (let r = 1; r < vals.length; r++) {
      const row = vals[r];
      if (row.every(c => c === '' || c === null)) continue;
      const name = String(row[ci.name] || '').trim();
      const dob  = ymd_(row[ci.dob]);
      if (!name) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) {
        skipped.push({ 이름: name, 사유: '생년월일 형식 오류: ' + dob });
        continue;
      }
      let iyongin = masterByNameDob[name + '|' + dob];
      let isTmp = false;
      if (!iyongin) {
        if (!autoReg) { notFound.push({ 이름: name, 생년월일: dob }); continue; }
        // 임시 이용인번호 자동 부여 (0000-001, 0000-002, ...)
        maxTmpSeq++;
        iyongin = '0000-' + String(maxTmpSeq).padStart(3, '0');
        mSh.appendRow(['', iyongin, name, dob, '', '', '', '', '', '', '', now, now, '', '', '', '']);
        masterByNameDob[name + '|' + dob] = iyongin;
        isTmp = true;
      }
      if (waitingSet.has(iyongin)) { alreadyWaiting.push({ 이름: name, 이용인번호: iyongin }); continue; }

      const rankN = (ci.rank !== -1 && row[ci.rank]) ? parseInt(String(row[ci.rank]).trim(), 10) : 0;
      const rankDateVal = rankN > 0 ? rankDate_(rankN) : '';
      wSh.appendRow(['', nextSeq_(), iyongin, '주간이용센터', today, '대기', '신규', '', '', now, '(주간이용센터 가져오기)', '', '', rankDateVal]);
      waitingSet.add(iyongin);
      added.push(isTmp ? { 이름: name, 이용인번호: iyongin, 임시: true } : { 이름: name, 이용인번호: iyongin });
    }
  });

  return { added: added.length, alreadyWaiting: alreadyWaiting.length,
           notFound: notFound, skipped: skipped, addedList: added };
}

// sourceId: 기존 명단을 담은 "구글 시트" 파일 ID (엑셀은 미리 구글시트로 변환)
// 각 탭(시트)에서 헤더 이름으로 열을 찾아 매핑한다.
//   이용자번호|이용인번호 → 이용인번호(키)   / 이름 / 생년월일 / 성별
//   치료명 → 치료영역 ("놀이치료"→"놀이")     / 대기일자 / 장애명→장애유형
//   상담내용 / 비고
// "삭제자" / "확인완료" 가 이름에 들어간 탭은 건너뛴다.
function api_importFromSource(p) {
  requireAdmin_();
  assertMasterLayout_();
  const sourceId = String(p && p.sourceId || '').trim();
  if (!sourceId) throw new Error('원본 구글시트 파일 ID를 입력하세요.');

  let src;
  try { src = SpreadsheetApp.openById(sourceId); }
  catch (e) { throw new Error('원본 파일을 열 수 없습니다. ID/공유 권한 확인: ' + e.message); }

  const doUpdate = !!(p && p.update);          // 기존 이용인/대기건도 갱신
  const doUpdateWaitDate = !!(p && p.updateWaitDate); // 대기일자까지 갱신(순번 영향)

  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  alignColumns_(wSh, WAIT_COLS);  // 순번기준일 열이 없으면 추가

  // 현재 상태 로드
  const masterByNo = {};
  rows_(MASTER).forEach(r => masterByNo[String(r['이용인번호']).trim()] = r);
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  // 이용인마스터 데이터 블록(2열~마지막열). 인덱스 = _row - 2
  const mBlock = nM ? mSh.getRange(2, 2, nM, MASTER_COLS.length - 1).getValues() : [];
  // 블록 인덱스 = MASTER_COLS 인덱스 - 1 (이용인번호가 idx 0)
  const mbi = h => MASTER_COLS.indexOf(h) - 1;
  const MB = { 이름: mbi('이름'), 생년월일: mbi('생년월일'), 성별: mbi('성별'), 핸드폰: mbi('핸드폰'), 장애유형: mbi('장애유형'), 장애정도: mbi('장애정도'), 수급유무: mbi('수급유무'), 수정일시: mbi('수정일시') };

  const waitByKey = {};   // 이용인번호|영역 → 대기('대기') 행 객체(_row 포함)
  rows_(WAIT).forEach(r => {
    if (r['대기상태'] === '대기') waitByKey[String(r['이용인번호']).trim() + '|' + r['치료영역']] = r;
  });
  const nW = Math.max(wSh.getLastRow() - 1, 0);
  const cCounsel = WAIT_COLS.indexOf('상담내용') + 1; // 비고는 바로 다음 열
  const cWdate = WAIT_COLS.indexOf('대기일자') + 1;
  const wCN = nW ? wSh.getRange(2, cCounsel, nW, 2).getValues() : []; // [상담내용, 비고]
  const wWD = nW ? wSh.getRange(2, cWdate, nW, 1).getValues() : [];   // [대기일자]
  let mUpd = 0, wUpd = 0;

  const findCol = (head, names) => {
    for (let i = 0; i < head.length; i++) {
      const h = String(head[i] || '').replace(/\s+/g, ' ').trim();
      for (const n of names) if (h === n || h.indexOf(n) === 0) return i;
    }
    return -1;
  };
  const areaFromChiryo = (v) => {
    let s = String(v || '').trim().replace(/치료$/, '').replace(/\s/g, '');
    if (MERGED_AREAS[s]) s = MERGED_AREAS[s];
    return AREAS.indexOf(s) !== -1 ? s : '';
  };
  const mapLevel = (v) => {
    const s = String(v || '').trim();
    if (/심한|중증|1급|2급|3급/.test(s)) return '심한';
    if (/심하지\s*않은|경증|4급|5급|6급/.test(s)) return '심하지 않은';
    return '';
  };
  const mapBenefit = (v) => {
    const s = String(v || '').trim();
    if (s === '' || /^(무|없음|해당없음|N)$/i.test(s)) return '무';
    return '유';
  };

  const now = new Date();
  const newMasterRows = [];
  const newWaitRows = [];
  const skipped = [];
  const perArea = {};
  let sheetsDone = [];

  src.getSheets().forEach(sh => {
    const nm = sh.getName();
    if (/삭제자|확인완료/.test(nm)) return;
    const vals = sh.getDataRange().getValues();
    if (vals.length < 2) return;
    const head = vals[0];
    const ci = {
      no: findCol(head, ['이용인번호', '이용자번호', '이용자 번호']),
      name: findCol(head, ['이름', '성명']),
      dob: findCol(head, ['생년월일', '생년 월일']),
      sex: findCol(head, ['성별']),
      chiryo: findCol(head, ['치료명', '치료영역', '치료 영역']),
      wdate: findCol(head, ['대기일자', '대기 일자', '접수일']),
      dis: findCol(head, ['장애명', '장애유형']),
      level: findCol(head, ['장애정도', '장애 정도', '장애등급']),
      benefit: findCol(head, ['수급유무', '수급 유무', '수급']),
      counsel: findCol(head, ['상담내용', '상담 내용']),
      note: findCol(head, ['비고']),
      rankDate: findCol(head, ['순번기준일']),
      rewait: findCol(head, ['재대기여부']),
    };
    if (ci.no === -1 || ci.name === -1 || ci.dob === -1) {
      skipped.push({ 시트: nm, 행: 1, 사유: '필수 열(이용인번호/이름/생년월일) 헤더를 못 찾음' });
      return;
    }
    sheetsDone.push(nm);

    for (let r = 1; r < vals.length; r++) {
      const row = vals[r];
      if (row.every(c => c === '' || c === null)) continue;
      const iyongin = String(row[ci.no] == null ? '' : row[ci.no]).trim();
      const name = String(row[ci.name] || '').trim();
      const dob = ymd_(row[ci.dob]);
      const area = ci.chiryo !== -1 ? areaFromChiryo(row[ci.chiryo]) : areaFromChiryo(nm);
      const wdate = ci.wdate !== -1 ? ymd_(row[ci.wdate]) : '';

      if (!iyongin) { skipped.push({ 시트: nm, 행: r + 1, 사유: '이용인번호 없음' }); continue; }
      if (!name) { skipped.push({ 시트: nm, 행: r + 1, 사유: '이름 없음' }); continue; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) { skipped.push({ 시트: nm, 행: r + 1, 사유: '생년월일 형식 오류: ' + dob }); continue; }
      if (!area) { skipped.push({ 시트: nm, 행: r + 1, 사유: '치료영역 판별 불가' }); continue; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(wdate)) { skipped.push({ 시트: nm, 행: r + 1, 사유: '대기일자 없음/오류' }); continue; }

      const srcSex = ci.sex !== -1 ? String(row[ci.sex] || '').trim() : '';
      const srcDis = ci.dis !== -1 ? String(row[ci.dis] || '').trim() : '';
      const srcLvl = ci.level !== -1 ? mapLevel(row[ci.level]) : '';
      const srcBen = ci.benefit !== -1 ? mapBenefit(row[ci.benefit]) : '';
      const srcCounsel = ci.counsel !== -1 ? String(row[ci.counsel] || '').trim() : '';
      const srcNote = ci.note !== -1 ? String(row[ci.note] || '').trim() : '';

      // 마스터 upsert
      const mExisting = masterByNo[iyongin];
      if (!mExisting) {
        // 순서 = MASTER_COLS: 연번,이용인번호,이름,생년월일,성별,핸드폰,장애유형,주장애,부장애,장애정도,수급유무,최초등록일,수정일시,사회진단일,사회진단메모
        newMasterRows.push(['', iyongin, name, dob, srcSex, '', srcDis, '', '', srcLvl, srcBen, now, now, '', '', '', '']);
        masterByNo[iyongin] = { _new: true };
      } else if (doUpdate && !mExisting._new && mExisting._row) {
        const bi = mExisting._row - 2;
        if (bi >= 0 && bi < mBlock.length) {
          let ch = false;
          const set = (key, val) => {
            if (val === '' || val == null) return;
            if (String(mBlock[bi][MB[key]]).trim() !== String(val).trim()) { mBlock[bi][MB[key]] = val; ch = true; }
          };
          set('이름', name); set('생년월일', dob); set('성별', srcSex);
          set('장애유형', srcDis); set('장애정도', srcLvl); set('수급유무', srcBen);
          if (ch) { mBlock[bi][MB.수정일시] = now; mUpd++; }
        }
      }

      // 대기명단
      const k = iyongin + '|' + area;
      const wExisting = waitByKey[k];
      if (!wExisting) {
        const srcRank = ci.rankDate !== -1 ? ymd_(row[ci.rankDate]) : '';
        const srcRewait = /재대기/.test((ci.rewait !== -1 ? String(row[ci.rewait] || '') : '') + srcNote) ? '재대기' : '신규';
        newWaitRows.push(['', null, iyongin, area, wdate, '대기', srcRewait, srcCounsel, srcNote, now, 'IMPORT', '', '', /^\d{4}-\d{2}-\d{2}$/.test(srcRank) ? srcRank : '']);
        waitByKey[k] = { _new: true };
        perArea[area] = (perArea[area] || 0) + 1;
      } else if (doUpdate && !wExisting._new && wExisting._row) {
        const wi = wExisting._row - 2;
        if (wi >= 0 && wi < wCN.length) {
          let ch = false;
          if (srcCounsel && String(wCN[wi][0]).trim() !== srcCounsel) { wCN[wi][0] = srcCounsel; ch = true; }
          if (srcNote && String(wCN[wi][1]).trim() !== srcNote) { wCN[wi][1] = srcNote; ch = true; }
          if (doUpdateWaitDate && wi < wWD.length && wdate && ymd_(wWD[wi][0]) !== wdate) { wWD[wi][0] = wdate; ch = true; }
          if (ch) wUpd++;
        }
      } else {
        skipped.push({ 시트: nm, 행: r + 1, 사유: '이미 대기중(' + area + ') — 갱신 안 함' });
      }
    }
  });

  // 갱신분 일괄 반영
  if (doUpdate && mUpd && mBlock.length) {
    mSh.getRange(2, 2, mBlock.length, MASTER_COLS.length - 1).setValues(mBlock);
  }
  if (doUpdate && wUpd) {
    if (wCN.length) wSh.getRange(2, cCounsel, wCN.length, 2).setValues(wCN);
    if (doUpdateWaitDate && wWD.length) wSh.getRange(2, cWdate, wWD.length, 1).setValues(wWD);
  }

  // 일괄 기록
  if (newMasterRows.length) {
    mSh.getRange(mSh.getLastRow() + 1, 1, newMasterRows.length, MASTER_COLS.length).setValues(newMasterRows);
    renumber_(mSh);
  }
  if (newWaitRows.length) {
    const ids = nextSeqBlock_(newWaitRows.length);
    newWaitRows.forEach((r, i) => r[1] = ids[i]);
    wSh.getRange(wSh.getLastRow() + 1, 1, newWaitRows.length, WAIT_COLS.length).setValues(newWaitRows);
    renumber_(wSh);
  }

  // 연령초과 자동전환
  const expired = expireOverAgeRows_();

  const report = {
    갱신모드: doUpdate,
    시트처리: sheetsDone,
    마스터신규: newMasterRows.length,
    마스터갱신: mUpd,
    대기명단추가: newWaitRows.length,
    대기명단갱신: wUpd,
    영역별: perArea,
    연령초과자동전환: expired,
    건너뜀: skipped.length,
    건너뜀상세: skipped.slice(0, 200),
  };
  log_('import', JSON.stringify({ 시트: sheetsDone, upd: doUpdate, m신규: report.마스터신규, m갱신: mUpd, 대기신규: report.대기명단추가, 대기갱신: wUpd, 초과: expired, skip: skipped.length }));
  return report;
}

// ============================================================
// 전체 이용인 명단에서 빈 핸드폰 채우기
// ============================================================
// 편집기에서:
//   checkPhoneBackfill()  → 원본과 대조해 '_점검_핸드폰보정' 탭에 계획 기록 (아무것도 안 고침)
//   → 탭의 '채울값' 열을 직접 수정/삭제/추가할 수 있음 (동명이인 수동채움, 오매칭 정정 등)
//   applyPhoneBackfill()  → '_점검_핸드폰보정' 탭을 읽어서, '채울값' 이 있는 행만 이용인마스터 핸드폰에 반영
//                           (마스터 핸드폰이 이미 차 있으면 안 건드림)
// 원본: "(용인수지) 전체 이용인명단". 매칭 우선순위: 이용인번호 → 이름+생년월일 → 이름(유일할 때).
// 값 우선순위: 원본 핸드폰 → (없으면) 원본 전화번호.
const ROSTER_SS_ID = '1A1loOYnUBtRMFPiEv0ePQJrMdg31oWHD7eWYamDs0tc';
const PHONE_TAB = '_점검_핸드폰보정';
function checkPhoneBackfill() { return phoneBackfill_(ROSTER_SS_ID); }

function applyPhoneBackfill() {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  assertMasterLayout_();
  const ps = ss.getSheetByName(PHONE_TAB);
  if (!ps) throw new Error(PHONE_TAB + ' 탭이 없습니다. 먼저 checkPhoneBackfill() 을 실행하세요.');
  const pv = ps.getDataRange().getValues();
  if (pv.length < 2) return '계획 탭이 비어 있습니다.';
  const ph = pv[0].map(x => String(x).trim());
  const pYb = ph.indexOf('연번'), pNo = ph.indexOf('이용인번호'), pVal = ph.indexOf('채울값');
  if (pYb < 0 || pVal < 0) throw new Error(PHONE_TAB + ' 탭 형식이 예상과 다릅니다 (연번/채울값 열 필요).');

  const cName = MASTER_COLS.indexOf('이름');
  const cNo = MASTER_COLS.indexOf('이용인번호'), cPhone = MASTER_COLS.indexOf('핸드폰'), cMod = MASTER_COLS.indexOf('수정일시');
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const mWide = nM ? mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues() : [];
  const byYb = {}, byNo = {};
  mWide.forEach((r, i) => {
    byYb[String(r[0]).trim()] = i;
    const k = String(r[cNo]).trim(); if (k) (byNo[k] = byNo[k] || []).push(i);
  });
  const pName = ph.indexOf('이름');

  // 매칭: 이용인번호 우선(그 사이 연번이 재정렬됐어도 안전) → 없으면 연번
  let filled = 0, skipBlank = 0, skipHas = 0, skipMiss = 0;
  const mismatch = [];
  for (let i = 1; i < pv.length; i++) {
    const yb = String(pv[i][pYb]).trim();
    const tNo = pNo >= 0 ? String(pv[i][pNo]).trim() : '';
    const val = normPhone_(pv[i][pVal]);
    if (!yb && !tNo) continue;
    if (!val) { skipBlank++; continue; }
    let mi = -1;
    if (tNo && byNo[tNo]) {
      if (byNo[tNo].length === 1) mi = byNo[tNo][0];
      else {
        // 같은 번호 여러 행이면 이름으로 좁힘
        const tn = pName >= 0 ? String(pv[i][pName]).trim() : '';
        const cand = byNo[tNo].filter(x => !tn || String(mWide[x][cName]).trim() === tn);
        if (cand.length === 1) mi = cand[0];
      }
    }
    if (mi < 0 && yb && byYb[yb] !== undefined) {
      const cand = byYb[yb];
      if (!tNo || String(mWide[cand][cNo]).trim() === tNo) mi = cand;
    }
    if (mi < 0) { skipMiss++; mismatch.push('연번 ' + yb + ' / 번호 ' + tNo + ' — 현재 마스터에서 못 찾음'); continue; }
    const mr = mWide[mi];
    if (normPhone_(mr[cPhone])) { skipHas++; continue; }
    mr[cPhone] = val; mr[cMod] = new Date();
    filled++;
  }
  if (filled) {
    mSh.getRange(2, cPhone + 1, mWide.length, 1).setValues(mWide.map(r => [r[cPhone]]));
    mSh.getRange(2, cMod + 1, mWide.length, 1).setValues(mWide.map(r => [r[cMod]]));
    log_('phoneBackfill', PHONE_TAB + ' 기준 핸드폰 채움 ' + filled + '건');
  }
  const rep = { 채움: filled, 건너뜀_채울값없음: skipBlank, 건너뜀_이미있음: skipHas, 건너뜀_행못찾음: skipMiss, 행불일치: mismatch };
  Logger.log(JSON.stringify(rep, null, 2));
  return rep;
}

function stripGuardian_(name) { return String(name || '').replace(/\s*[（(].*$/, '').replace(/\s+/g, '').trim(); }
function dobFromRRN_(rrn, refYmd) {
  const s = String(rrn || '').replace(/[^0-9]/g, '');
  if (s.length < 6) return '';
  const mm = s.slice(2, 4), dd = s.slice(4, 6);
  if (+mm < 1 || +mm > 12 || +dd < 1 || +dd > 31) return '';
  const yy = s.slice(0, 2);
  let cands = ['19' + yy + '-' + mm + '-' + dd, '20' + yy + '-' + mm + '-' + dd];
  const g = s.length >= 7 ? s[6] : '';
  if (g === '1' || g === '2' || g === '5' || g === '6') cands = ['19' + yy + '-' + mm + '-' + dd];
  else if (g === '3' || g === '4' || g === '7' || g === '8') cands = ['20' + yy + '-' + mm + '-' + dd];
  if (cands.length > 1) {
    // 주민번호 뒷자리가 없어 세기를 모를 때: 20yy 가 오늘 이전이면 20yy (19yy 면 100세 이상이라 사실상 없음).
    // (2026-11-05 수정: 예전엔 19yy 를 골라 2015년생이 1915년생으로 들어갔음)
    const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
    return cands[1] <= today ? cands[1] : cands[0];
  }
  return cands[0];
}
function normPhone_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  const d = s.replace(/[^0-9]/g, '');
  if (d.length < 9) return '';                 // 번호로 보기 어려움
  return s.replace(/\s+/g, '');
}

function phoneBackfill_(rosterId) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  assertMasterLayout_();
  const cNo = MASTER_COLS.indexOf('이용인번호');
  const cName = MASTER_COLS.indexOf('이름');
  const cDob = MASTER_COLS.indexOf('생년월일');
  const cPhone = MASTER_COLS.indexOf('핸드폰');
  const cMod = MASTER_COLS.indexOf('수정일시');
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const mWide = nM ? mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues() : [];

  // --- 원본 로딩 ---
  let rs;
  try { rs = SpreadsheetApp.openById(rosterId); }
  catch (e) { throw new Error('원본 명단 시트를 열 수 없습니다(공유 권한 확인): ' + e.message); }
  const rSh = rs.getSheets()[0];
  const rv = rSh.getDataRange().getValues();
  let hdr = -1;
  for (let i = 0; i < Math.min(rv.length, 20); i++) {
    const row = rv[i].map(x => String(x).trim());
    if (row.indexOf('이용자번호') !== -1 && row.indexOf('핸드폰') !== -1) { hdr = i; break; }
  }
  if (hdr === -1) throw new Error('원본에서 헤더행(이용자번호/핸드폰)을 찾지 못했습니다.');
  const H = rv[hdr].map(x => String(x).trim());
  const ri = {
    no: H.indexOf('이용자번호'), name: H.indexOf('이용자명'), rrn: H.indexOf('주민번호'),
    tel: H.indexOf('전화번호'), mob: H.indexOf('핸드폰'), end: H.indexOf('종결여부'),
  };

  const byNo = {}, byNameDob = {}, byName = {};
  for (let i = hdr + 1; i < rv.length; i++) {
    const row = rv[i];
    const no = (ri.no >= 0) ? canonIyongin_(row[ri.no]) : { ok: false };
    const nm = stripGuardian_(ri.name >= 0 ? row[ri.name] : '');
    if (!nm && !no.ok) continue;
    const phone = normPhone_(ri.mob >= 0 ? row[ri.mob] : '') || normPhone_(ri.tel >= 0 ? row[ri.tel] : '');
    const phoneSrc = normPhone_(ri.mob >= 0 ? row[ri.mob] : '') ? '핸드폰' : (normPhone_(ri.tel >= 0 ? row[ri.tel] : '') ? '전화번호' : '');
    const dob = dobFromRRN_(ri.rrn >= 0 ? row[ri.rrn] : '');
    const ended = String(ri.end >= 0 ? row[ri.end] : '').trim();
    const rec = { phone: phone, src: phoneSrc, name: nm, no: no.ok ? no.canon : '', dob: dob, ended: ended };
    if (no.ok && byNo[no.canon] === undefined) byNo[no.canon] = rec;
    if (nm && dob) { const k = nm + '|' + dob; if (byNameDob[k] === undefined) byNameDob[k] = rec; }
    if (nm) (byName[nm] = byName[nm] || []).push(rec);
  }

  const plan = [];
  mWide.forEach(mr => {
    if (normPhone_(mr[cPhone])) return;                       // 이미 있음
    const mNo = canonIyongin_(mr[cNo]);
    const mName = stripGuardian_(mr[cName]);
    const mDob = ymd_(mr[cDob]);
    let hit = null, how = '', note = '';
    if (mNo.ok && byNo[mNo.canon]) {
      hit = byNo[mNo.canon]; how = '이용인번호';
      if (hit.name && mName && hit.name !== mName) note = '원본 이름 불일치(' + hit.name + ') — 확인요망';
    }
    if (!hit && mName && mDob && byNameDob[mName + '|' + mDob]) { hit = byNameDob[mName + '|' + mDob]; how = '이름+생년월일'; }
    if (!hit && mName && byName[mName]) {
      const cands = byName[mName];
      if (cands.length === 1) { hit = cands[0]; how = '이름(유일)'; }
      else {
        note = '동명이인 ' + cands.length + '명 — 수동확인';
        plan.push({ 연번: mr[0], 이용인번호: mr[cNo], 이름: mr[cName], 생년월일: mDob, 채울값: '', 출처: '', 비고: note + ' / 후보번호: ' + cands.map(c => (c.no || '?') + (c.phone ? ('=' + c.phone) : '')).join(', ') });
        return;
      }
    }
    if (!hit) { plan.push({ 연번: mr[0], 이용인번호: mr[cNo], 이름: mr[cName], 생년월일: mDob, 채울값: '', 출처: '', 비고: '원본에서 못 찾음' }); return; }
    if (!hit.phone) { plan.push({ 연번: mr[0], 이용인번호: mr[cNo], 이름: mr[cName], 생년월일: mDob, 채울값: '', 출처: how, 비고: '원본에도 번호 없음' + (hit.ended ? ' (종결)' : '') }); return; }
    plan.push({ 연번: mr[0], 이용인번호: mr[cNo], 이름: mr[cName], 생년월일: mDob, 채울값: hit.phone, 출처: how + '·' + hit.src + (hit.ended ? ' (종결)' : ''), 비고: note });
  });

  // 계획 탭 기록 (이 탭의 '채울값' 을 사람이 검토·수정한 뒤 applyPhoneBackfill() 이 반영)
  let ps = ss.getSheetByName(PHONE_TAB); if (!ps) ps = ss.insertSheet(PHONE_TAB);
  ps.clear();
  const head = ['연번', '이용인번호', '이름', '생년월일', '채울값', '출처', '비고'];
  ps.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (plan.length) ps.getRange(2, 1, plan.length, head.length).setValues(
    plan.map(p => [p.연번, p.이용인번호, p.이름, p.생년월일, p.채울값, p.출처, p.비고]));
  ps.setFrozenRows(1); ps.autoResizeColumns(1, head.length);

  const report = {
    빈핸드폰_대상: plan.length,
    채울수있음: plan.filter(p => p.채울값).length,
    못채움: plan.filter(p => !p.채울값).length,
    기록시트: PHONE_TAB,
    안내: PHONE_TAB + ' 탭에서 채울값 열을 검토·수정한 뒤 applyPhoneBackfill() 실행',
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// ============================================================
// 이용인번호 형식 통일 (YYYY-N / YYYY-NN  →  YYYY-NNN)
// ============================================================
// 편집기에서 실행:
//   checkIyonginNo()  → 검사만 (무엇이 어떻게 바뀌는지 미리보기)
//   applyIyonginNo()  → 실제로 이용인마스터 + 대기명단 두 시트에 반영
// 규칙: "YYYY-숫자(1~3자리)" 를 "YYYY-" + 3자리 0채움 으로. 이미 3자리면 그대로.
//   - 4자리 이상 숫자, 형식 불명(하이픈 없음 등) → 건드리지 않고 보고만.
//   - 정규화하면 서로 같아지는 값이 2개 이상 있으면(예: 2024-30 과 2024-030 공존)
//     → 동일인 병합이 필요한 상황이라 자동 변경하지 않고 "충돌"로 보고. 나머지는 반영.
function checkIyonginNo() { return normalizeIyonginNo(false); }
function applyIyonginNo() { return normalizeIyonginNo(true); }

// 손봐야 할 이용인번호 행 전체(자동변환대상 + 충돌 + 형식불명)를
// 스프레드시트 '_점검_이용인번호' 탭에 유형별로 기록한다. 실행 로그는 잘리므로 이 탭에서 확인.
function listBadIyonginNo() { return checkIyonginNoToSheet(); }
function checkIyonginNoToSheet() {
  const r = normalizeIyonginNo(false);
  const ss = getSS_();
  const NM = '_점검_이용인번호';
  let sh = ss.getSheetByName(NM);
  if (!sh) sh = ss.insertSheet(NM);
  sh.clear();
  const head = ['유형', '위치', '연번', '대기ID', '이용인번호칸_값', '제안값', '이름', '생년월일', '치료영역', '대기일자', '비고'];
  const rows = r.점검행.map(x => [
    x.유형, x.위치, x.연번, x.대기ID || '', x.값, x.제안값 || '',
    x.이름 || '', x.생년월일 || '', x.치료영역 || '', x.대기일자 || '', x.비고 || '',
  ]);
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (rows.length) sh.getRange(2, 1, rows.length, head.length).setValues(rows);
  sh.setFrozenRows(1);
  sh.autoResizeColumns(1, head.length);
  const report = {
    집계: r.집계,
    기록시트: NM + ' — 총 ' + rows.length + '행 (자동변환대상 ' + r.집계.자동변환행 + ' / 충돌 ' + r.집계.충돌행 + ' / 형식불명 ' + r.집계.형식불명행 + ')',
    안내: '자동변환대상은 applyIyonginNo() 로 일괄 처리됩니다. 충돌·형식불명은 이 탭 보고 수동 처리하세요.',
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

function canonIyongin_(raw) {
  // 하이픈은 ASCII '-' 외에 en/em/figure/full-width dash 도 허용해서 정규화한다.
  const s = String(raw == null ? '' : raw).trim().replace(/[‐-―﹘﹣－]/g, '-');
  const m = s.match(/^(\d{4})-0*(\d{1,3})$/);
  if (!m) return { ok: false, s: s };
  return { ok: true, s: s, canon: m[1] + '-' + ('00' + m[2]).slice(-3) };
}

function normalizeIyonginNo(apply) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  const cM = MASTER_COLS.indexOf('이용인번호') + 1;
  const cW = WAIT_COLS.indexOf('이용인번호') + 1;
  const cMname = MASTER_COLS.indexOf('이름');
  const cMdob = MASTER_COLS.indexOf('생년월일');
  const cWid = WAIT_COLS.indexOf('대기ID');
  const cWarea = WAIT_COLS.indexOf('치료영역');
  const cWdate = WAIT_COLS.indexOf('대기일자');
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const nW = Math.max(wSh.getLastRow() - 1, 0);
  // 연번·이름·대기ID 등 맥락을 같이 보려고 전체 열을 읽는다.
  const mWide = nM ? mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues() : [];
  const wWide = nW ? wSh.getRange(2, 1, nW, WAIT_COLS.length).getValues() : [];

  // 1차: canon 그룹 집계
  const groups = {};   // canon → { raws:{}, m, w }
  const scan = (row, valCol, where) => {
    const c = canonIyongin_(row[valCol - 1]);
    if (!c.ok) return c;
    const g = groups[c.canon] || (groups[c.canon] = { raws: {}, m: 0, w: 0 });
    g.raws[c.s] = true;
    if (where === '마스터') g.m++; else g.w++;
    return c;
  };
  mWide.forEach(row => scan(row, cM, '마스터'));
  wWide.forEach(row => scan(row, cW, '대기'));

  const isConflict = {};   // canon → true
  const rename = {};       // oldRaw → canon
  const changes = [];
  let alreadyOk = 0;
  Object.keys(groups).forEach(canon => {
    const raws = Object.keys(groups[canon].raws);
    const diff = raws.filter(x => x !== canon);
    if (raws.length > 1) { isConflict[canon] = true; return; }
    if (diff.length === 0) { alreadyOk += groups[canon].m + groups[canon].w; return; }
    rename[diff[0]] = canon;
    changes.push({ 기존: diff[0], 변경: canon });
  });

  // 2차: 손봐야 할 행을 유형별로 수집
  const rowReport = [];
  const classify = (row, valCol, where) => {
    const c = canonIyongin_(row[valCol - 1]);
    const base = where === '마스터'
      ? { 위치: where, 연번: row[0], 이름: row[cMname], 생년월일: ymd_(row[cMdob]) }
      : { 위치: where, 연번: row[0], 대기ID: row[cWid], 치료영역: row[cWarea], 대기일자: ymd_(row[cWdate]) };
    if (!c.ok) {
      if (c.s === '') return;
      rowReport.push(Object.assign(base, { 유형: '형식불명', 값: c.s, 제안값: '', 비고: '번호가 아닌 값(날짜 등)' }));
      return;
    }
    if (isConflict[c.canon]) {
      rowReport.push(Object.assign(base, { 유형: '충돌', 값: c.s, 제안값: c.canon, 비고: '정규형(' + c.canon + ')이 이미 존재 — 같은 사람인지 확인 후 병합' }));
      return;
    }
    if (c.s !== c.canon) {
      rowReport.push(Object.assign(base, { 유형: '자동변환대상', 값: c.s, 제안값: c.canon, 비고: 'applyIyonginNo() 가 처리' }));
    }
  };
  mWide.forEach(row => classify(row, cM, '마스터'));
  wWide.forEach(row => classify(row, cW, '대기'));
  const typeOrder = { '자동변환대상': 0, '충돌': 1, '형식불명': 2 };
  rowReport.sort((a, b) =>
    (typeOrder[a.유형] - typeOrder[b.유형]) ||
    a.위치.localeCompare(b.위치) ||
    (Number(a.연번) - Number(b.연번)));

  // 적용 (자동변환대상만)
  let mHit = 0, wHit = 0;
  if (apply && changes.length) {
    for (let i = 0; i < mWide.length; i++) {
      const c = canonIyongin_(mWide[i][cM - 1]);
      if (c.ok && rename[c.s]) { mWide[i][cM - 1] = rename[c.s]; mHit++; }
    }
    for (let i = 0; i < wWide.length; i++) {
      const c = canonIyongin_(wWide[i][cW - 1]);
      if (c.ok && rename[c.s]) { wWide[i][cW - 1] = rename[c.s]; wHit++; }
    }
    if (mHit) mSh.getRange(2, cM, mWide.length, 1).setValues(mWide.map(r => [r[cM - 1]]));
    if (wHit) wSh.getRange(2, cW, wWide.length, 1).setValues(wWide.map(r => [r[cW - 1]]));
    log_('normalizeNo', '이용인번호 정규화 — 마스터 ' + mHit + '셀 / 대기 ' + wHit + '셀 / 변환종류 ' + changes.length + ' / 충돌그룹 ' + Object.keys(isConflict).length);
  }

  const cnt = t => rowReport.filter(x => x.유형 === t).length;
  const 집계 = {
    검사한행: { 마스터: nM, 대기: nW },
    이미정규_행수: alreadyOk,
    자동변환종류: changes.length,
    자동변환행: cnt('자동변환대상'),
    충돌행: cnt('충돌'),
    충돌그룹: Object.keys(isConflict),
    형식불명행: cnt('형식불명'),
  };
  const report = {
    적용: !!apply,
    집계: 집계,
    변환매핑: changes.slice(0, 300),
    점검행: rowReport,
    적용결과: apply ? { 마스터셀변경: mHit, 대기셀변경: wHit } : 'applyIyonginNo() 로 실행하면 자동변환대상이 반영됩니다',
  };
  Logger.log(JSON.stringify(Object.assign({}, report, { 점검행: '(' + rowReport.length + '행 — listBadIyonginNo() 로 _점검_이용인번호 탭에서 확인)' }), null, 2));
  return report;
}

// ============================================================
// 충돌 번호 병합 (YYYY-NN 과 YYYY-NNN 이 같은 사람으로 공존하는 케이스)
// ============================================================
// 편집기에서:
//   mergeConflictNumbers()            → 계획만. '_병합계획_이용인번호' 탭에 유지/삭제 계획을 쓴다.
//   mergeConflictNumbersApply()       → 계획대로 실제 반영 (되돌리기 어려움 — 계획 먼저 확인!)
//   mergeConflictNumbersApplyExcept('2025-025, 2026-039')  → 특정 정규번호는 제외하고 반영
// 처리: 각 충돌 정규번호 C 에 대해
//   1) 대기명단의 해당 행 이용인번호를 모두 C 로 통일
//   2) 같은 (이용인번호 C + 치료영역 + 대기상태) 로 2행 이상이면 대기일자 빠른 1행만 남기고 삭제
//   3) 이용인마스터의 해당 행 이용인번호를 C 로 통일 → C 가 2행이면 정보가 더 채워진 1행만 남기고 삭제
//   4) 연번 재정렬 + 로그
function mergeConflictNumbers() { return conflictMerge_(false, []); }
function mergeConflictNumbersApply() { return conflictMerge_(true, []); }
function mergeConflictNumbersApplyExcept(csv) {
  return conflictMerge_(true, String(csv || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean));
}

function conflictMerge_(apply, exclude) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  const cM = MASTER_COLS.indexOf('이용인번호');
  const cW = WAIT_COLS.indexOf('이용인번호');
  const cMname = MASTER_COLS.indexOf('이름');
  const cMdob = MASTER_COLS.indexOf('생년월일');
  const cMreg = MASTER_COLS.indexOf('최초등록일');
  const cWid = WAIT_COLS.indexOf('대기ID');
  const cWarea = WAIT_COLS.indexOf('치료영역');
  const cWstatus = WAIT_COLS.indexOf('대기상태');
  const cWwdate = WAIT_COLS.indexOf('대기일자');
  const cWreg = WAIT_COLS.indexOf('등록일시');
  const infoCols = ['이름', '생년월일', '성별', '핸드폰', '장애유형', '장애정도', '수급유무'].map(h => MASTER_COLS.indexOf(h));

  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const nW = Math.max(wSh.getLastRow() - 1, 0);
  const mWide = nM ? mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues() : [];
  const wWide = nW ? wSh.getRange(2, 1, nW, WAIT_COLS.length).getValues() : [];
  const excl = {}; exclude.forEach(e => excl[e] = true);

  // 충돌 정규번호 파악: (1) 표기 형태가 2가지 이상  또는  (2) 같은 번호가 마스터에 2행 이상
  const raw = {};
  const mCnt = {};
  mWide.forEach(r => {
    const c = canonIyongin_(r[cM]);
    if (c.ok) { (raw[c.canon] = raw[c.canon] || {})[c.s] = 1; mCnt[c.canon] = (mCnt[c.canon] || 0) + 1; }
  });
  wWide.forEach(r => { const c = canonIyongin_(r[cW]); if (c.ok) (raw[c.canon] = raw[c.canon] || {})[c.s] = 1; });
  const conflictCanons = Object.keys(raw).filter(c => (Object.keys(raw[c]).length > 1 || (mCnt[c] || 0) > 1) && !excl[c]);

  const plan = [];          // 계획 탭 행
  const mDelRows = [];      // 삭제할 마스터 물리행 (오름차순 수집 → 내림차순 삭제)
  const wDelRows = [];
  const mSetIdx = [];       // 이용인번호를 canon 으로 바꿀 마스터 배열 인덱스
  const wSetIdx = [];

  conflictCanons.sort().forEach(C => {
    // --- 마스터 ---
    const mHits = [];
    mWide.forEach((r, i) => { const c = canonIyongin_(r[cM]); if (c.ok && c.canon === C) mHits.push(i); });
    const score = i => infoCols.reduce((s, col) => s + (String(mWide[i][col] || '').trim() ? 1 : 0), 0);
    mHits.sort((a, b) => (score(b) - score(a)) || (Number(mWide[a][0]) - Number(mWide[b][0])));
    const mKeep = mHits.length ? mHits[0] : -1;
    const names = mHits.map(i => String(mWide[i][cMname] || '').trim());
    const dobs = mHits.map(i => ymd_(mWide[i][cMdob]));
    const samePerson = names.every(n => n === names[0]) && dobs.every(d => d === dobs[0]);
    mHits.forEach(i => {
      const isKeep = i === mKeep;
      if (!isKeep) mDelRows.push(i + 2);
      if (isKeep && String(mWide[i][cM]).trim() !== C) mSetIdx.push(i);
      plan.push({
        정규번호: C, 시트: '이용인마스터', 물리행: i + 2, 연번: mWide[i][0],
        현재값: String(mWide[i][cM]), 이름: mWide[i][cMname], 생년월일: ymd_(mWide[i][cMdob]),
        치료영역: '', 대기상태: '',
        조치: isKeep ? (String(mWide[i][cM]).trim() !== C ? '유지·번호→' + C : '유지') : '삭제(중복)',
        사유: mHits.length > 1 ? (samePerson ? '동일인 중복행' : '⚠️이름/생년월일 불일치 — 확인요망') : '단독',
      });
    });

    // --- 대기 ---
    const wHits = [];
    wWide.forEach((r, i) => { const c = canonIyongin_(r[cW]); if (c.ok && c.canon === C) wHits.push(i); });
    const byKey = {};
    wHits.forEach(i => {
      const k = String(wWide[i][cWarea]).trim() + '|' + String(wWide[i][cWstatus]).trim();
      (byKey[k] = byKey[k] || []).push(i);
    });
    Object.keys(byKey).forEach(k => {
      const arr = byKey[k];
      arr.sort((a, b) => (ymd_(wWide[a][cWwdate]).localeCompare(ymd_(wWide[b][cWwdate])))
        || (new Date(wWide[a][cWreg]) - new Date(wWide[b][cWreg])));
      arr.forEach((i, idx) => {
        const isKeep = idx === 0;
        if (!isKeep) wDelRows.push(i + 2);
        if (isKeep && String(wWide[i][cW]).trim() !== C) wSetIdx.push(i);
        plan.push({
          정규번호: C, 시트: '대기명단', 물리행: i + 2, 연번: wWide[i][0],
          현재값: String(wWide[i][cW]), 이름: '', 생년월일: '',
          치료영역: wWide[i][cWarea], 대기상태: wWide[i][cWstatus],
          조치: isKeep ? (String(wWide[i][cW]).trim() !== C ? '유지·번호→' + C : '유지') : '삭제(중복)',
          사유: arr.length > 1 ? '같은 영역·상태 중복' : '단독',
        });
      });
    });
  });

  // 계획 탭 기록
  const NM = '_병합계획_이용인번호';
  let ps = ss.getSheetByName(NM);
  if (!ps) ps = ss.insertSheet(NM);
  ps.clear();
  const head = ['정규번호', '시트', '물리행', '연번', '현재값', '이름', '생년월일', '치료영역', '대기상태', '조치', '사유'];
  plan.sort((a, b) => a.정규번호.localeCompare(b.정규번호) || a.시트.localeCompare(b.시트) || (a.물리행 - b.물리행));
  ps.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (plan.length) ps.getRange(2, 1, plan.length, head.length).setValues(
    plan.map(p => [p.정규번호, p.시트, p.물리행, p.연번, p.현재값, p.이름, p.생년월일, p.치료영역, p.대기상태, p.조치, p.사유]));
  ps.setFrozenRows(1);

  let applied = null;
  if (apply) {
    // 1) 이용인번호 canon 통일 (유지 행)
    mSetIdx.forEach(i => mWide[i][cM] = canonIyongin_(mWide[i][cM]).canon);
    wSetIdx.forEach(i => wWide[i][cW] = canonIyongin_(wWide[i][cW]).canon);
    if (mSetIdx.length) mSh.getRange(2, cM + 1, mWide.length, 1).setValues(mWide.map(r => [r[cM]]));
    if (wSetIdx.length) wSh.getRange(2, cW + 1, wWide.length, 1).setValues(wWide.map(r => [r[cW]]));
    // 2) 중복행 삭제 (물리행 내림차순)
    wDelRows.sort((a, b) => b - a).forEach(r => wSh.deleteRow(r));
    mDelRows.sort((a, b) => b - a).forEach(r => mSh.deleteRow(r));
    // 3) 연번 재정렬
    renumber_(mSh); renumber_(wSh);
    log_('mergeConflict', '충돌병합 — 정규번호 ' + conflictCanons.length + ' / 마스터삭제 ' + mDelRows.length + ' / 대기삭제 ' + wDelRows.length + ' / 제외 [' + exclude.join(',') + ']');
    applied = { 마스터삭제: mDelRows.length, 대기삭제: wDelRows.length, 번호통일_마스터: mSetIdx.length, 번호통일_대기: wSetIdx.length };
  }

  const report = {
    적용: !!apply,
    충돌정규번호: conflictCanons,
    제외: exclude,
    계획: { 마스터삭제: mDelRows.length, 대기삭제: wDelRows.length, 번호통일_마스터: mSetIdx.length, 번호통일_대기: wSetIdx.length, 계획행: plan.length },
    기록시트: NM,
    적용결과: applied || 'mergeConflictNumbersApply() 로 실행하면 계획대로 반영됩니다',
    주의: plan.filter(p => p.사유.indexOf('⚠') === 0).map(p => p.정규번호 + ' / ' + p.현재값 + ' / ' + p.이름),
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// ============================================================
// 장애유형 표준화 (자유표기 → DIS_TYPES 18종, 중복장애는 주장애/부장애 분리)
// ============================================================
// 편집기에서:
//   checkDisabilityType()  → 검사만 (무엇이 어떻게 바뀔지)
//   listBadDisType()       → 판정 불가 + 변경 대상 전체를 '_점검_장애유형' 탭에 기록
//   → 탭의 '판별불가' 행에서 '표준_장애유형' 열(+ 중복이면 주장애·부장애)을 직접 채운다
//   applyDisabilityType()  → (1) 자동 판정되는 것 반영  + (2) '_점검_장애유형' 탭에 사람이 채운 값 반영
// 규칙: canonDisType_() 로 표준값 판정. "자폐"·"자폐성"→"자폐성장애", "뇌병변/언어"→중복장애(주:뇌병변장애,부:언어장애).
const DIS_CHECK_TAB = '_점검_장애유형';
function checkDisabilityType() { return normDisType_(false); }
function applyDisabilityType() {
  const auto = normDisType_(true);
  const manual = applyDisTypeFromTab_();
  const rep = { 자동반영: auto.집계, 탭수동반영: manual };
  Logger.log(JSON.stringify(rep, null, 2));
  return rep;
}

// _점검_장애유형 탭에서 사람이 채운 '표준_장애유형'(+주/부장애)을 이용인마스터에 반영.
function applyDisTypeFromTab_() {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  assertMasterLayout_();
  const ps = ss.getSheetByName(DIS_CHECK_TAB);
  if (!ps || ps.getLastRow() < 2) return { 처리: 0, 안내: DIS_CHECK_TAB + ' 탭 없음/비어있음' };
  const pv = ps.getDataRange().getValues();
  const ph = pv[0].map(x => String(x).trim());
  const pYb = ph.indexOf('연번'), pName = ph.indexOf('이름'), pCur = ph.indexOf('현재값'),
    pStd = ph.indexOf('표준_장애유형'), pJu = ph.indexOf('주장애'), pBu = ph.indexOf('부장애');
  if (pYb < 0 || pStd < 0) throw new Error(DIS_CHECK_TAB + ' 탭 형식이 예상과 다릅니다.');
  const cType = MASTER_COLS.indexOf('장애유형'), cJu = MASTER_COLS.indexOf('주장애'),
    cBu = MASTER_COLS.indexOf('부장애'), cName = MASTER_COLS.indexOf('이름'), cMod = MASTER_COLS.indexOf('수정일시');
  const nM = mSh.getLastRow() - 1;
  const wide = mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues();
  const byYb = {};
  wide.forEach((r, i) => { byYb[String(r[0]).trim()] = i; });

  let done = 0;
  const bad = [], miss = [];
  for (let i = 1; i < pv.length; i++) {
    const yb = String(pv[i][pYb]).trim();
    const std = String(pv[i][pStd]).trim();
    if (!yb || !std) continue;                                  // 안 채운 행은 건너뜀
    if (DIS_TYPES.indexOf(std) === -1) { bad.push('연번 ' + yb + ': "' + std + '" 표준값 아님'); continue; }
    const mi = byYb[yb];
    if (mi === undefined) { miss.push('연번 ' + yb + ' 마스터에 없음'); continue; }
    const tn = pName >= 0 ? String(pv[i][pName]).trim() : '';
    if (tn && String(wide[mi][cName]).trim() !== tn) { miss.push('연번 ' + yb + ' 이름 불일치'); continue; }
    const ju = (std === '중복장애' && pJu >= 0) ? String(pv[i][pJu]).trim() : '';
    const bu = (std === '중복장애' && pBu >= 0) ? String(pv[i][pBu]).trim() : '';
    if (std === '중복장애' && (DIS_BASE.indexOf(ju) === -1 || DIS_BASE.indexOf(bu) === -1)) {
      bad.push('연번 ' + yb + ': 중복장애면 주장애·부장애를 표준값으로 채워야 함');
      continue;
    }
    if (String(wide[mi][cType]).trim() === std && String(wide[mi][cJu]).trim() === ju && String(wide[mi][cBu]).trim() === bu) continue;
    mSh.getRange(mi + 2, cType + 1).setValue(std);
    mSh.getRange(mi + 2, cJu + 1).setValue(ju);
    mSh.getRange(mi + 2, cBu + 1).setValue(bu);
    mSh.getRange(mi + 2, cMod + 1).setValue(new Date());
    done++;
  }
  if (done) log_('disTypeManual', done + '건 ' + DIS_CHECK_TAB + ' 탭에서 반영');
  return { 처리: done, 표준값아님: bad, 못찾음: miss };
}
function listBadDisType() {
  const r = normDisType_(false);
  const ss = getSS_();
  const NM = '_점검_장애유형';
  let sh = ss.getSheetByName(NM);
  if (!sh) sh = ss.insertSheet(NM);
  sh.clear();
  const head = ['유형', '연번', '이름', '현재값', '표준_장애유형', '주장애', '부장애', '비고'];
  const rows = r.점검행.map(x => [x.유형, x.연번, x.이름, x.현재값, x.표준 || '', x.주 || '', x.부 || '', x.비고 || '']);
  sh.getRange(1, 1, 1, head.length).setValues([head]).setFontWeight('bold');
  if (rows.length) sh.getRange(2, 1, rows.length, head.length).setValues(rows);
  sh.setFrozenRows(1);
  sh.autoResizeColumns(1, head.length);
  const report = { 집계: r.집계, 기록시트: NM + ' — ' + rows.length + '행', 안내: '변경대상은 applyDisabilityType() 가 처리. 판별불가는 이 탭 보고 수동.' };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// 이용인마스터 물리 헤더가 MASTER_COLS(앞 15개)와 일치하는지 검사. 불일치면 positional write 를 막는다.
function assertMasterLayout_() {
  const sh = getSS_().getSheetByName(MASTER);
  if (sh.getMaxColumns() < MASTER_COLS.length) sh.insertColumnsAfter(sh.getMaxColumns(), MASTER_COLS.length - sh.getMaxColumns());
  const head = sh.getRange(1, 1, 1, MASTER_COLS.length).getValues()[0].map(v => String(v).trim());
  // 나중에 맨 끝에 붙인 칸(오전가능 2026-10-07, 감면구분 2026-11-05): 헤더가 없고 그 열이 비어 있으면 자동으로 헤더를 단다
  ['오전가능', '감면구분'].forEach(col => {
    const iAm = MASTER_COLS.indexOf(col);
    if (head[iAm] !== '') return;
    const n = sh.getLastRow() - 1;
    const empty = n < 1 || sh.getRange(2, iAm + 1, n, 1).getValues().every(r => r[0] === '');
    if (empty) { sh.getRange(1, iAm + 1).setValue(col).setFontWeight('bold'); head[iAm] = col; }
  });
  for (let i = 0; i < MASTER_COLS.length; i++) {
    if (head[i] !== MASTER_COLS[i]) {
      throw new Error('이용인마스터 컬럼 순서가 코드와 다릅니다. ' + (i + 1) + '번째 열이 "' + head[i] + '" (코드 기대: "' + MASTER_COLS[i] + '"). 편집기에서 reorderMasterColumns() 실행 필요.');
    }
  }
}

// 이용인마스터 물리 컬럼을 MASTER_COLS 순서에 맞춘다 (주장애/부장애를 장애유형 바로 뒤로).
// 데이터는 컬럼과 함께 이동하므로 안전. 편집기에서 1회 실행.
function reorderMasterColumns() {
  const sh = getSS_().getSheetByName(MASTER);
  const readHead = () => sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(v => String(v).trim());
  const h0 = readHead();
  const cType = h0.indexOf('장애유형') + 1;
  const cJu = h0.indexOf('주장애') + 1;
  const cBu = h0.indexOf('부장애') + 1;
  if (!cType || !cJu || !cBu) throw new Error('헤더(장애유형/주장애/부장애)를 못 찾음 — 먼저 setup() 실행');
  if (cJu === cType + 1 && cBu === cType + 2) return { 상태: '이미 정렬됨', 헤더: h0.slice(0, 15) };
  if (cBu !== cJu + 1) throw new Error('주장애·부장애가 인접해 있지 않습니다 (' + cJu + ', ' + cBu + '). 시트에서 두 열을 나란히 붙여놓고 다시 실행하세요.');
  sh.moveColumns(sh.getRange(1, cJu, 1, 2), cType + 1);   // 주장애+부장애 2열을 장애유형 뒤로
  const h1 = readHead();
  try { assertMasterLayout_(); } catch (e) { return { 상태: '이동은 됐으나 검증 실패', 오류: e.message, 이후헤더: h1.slice(0, 15) }; }
  log_('reorderMasterColumns', h0.slice(0, 15).join(',') + ' → ' + h1.slice(0, 15).join(','));
  return { 상태: '완료', 이전: h0.slice(0, 15), 이후: h1.slice(0, 15) };
}

function normDisType_(apply) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  assertMasterLayout_();
  const cType = MASTER_COLS.indexOf('장애유형');
  const cJu = MASTER_COLS.indexOf('주장애');
  const cBu = MASTER_COLS.indexOf('부장애');
  const cName = MASTER_COLS.indexOf('이름');
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  if (cJu === -1 || cBu === -1) throw new Error('주장애/부장애 열이 없습니다. 먼저 setup() 을 실행하세요.');
  const wide = nM ? mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues() : [];

  const rowReport = [];
  let ok = 0, already = 0, bad = 0, dup = 0;
  wide.forEach(row => {
    const cur = String(row[cType] == null ? '' : row[cType]).trim();
    const curJu = String(row[cJu] || '').trim();
    const curBu = String(row[cBu] || '').trim();
    // 이미 '중복장애' 로 지정된 행: 주장애가 표준값이면 그대로 둠. 아니면 수동확인.
    if (cur === '중복장애') {
      if (curJu && DIS_BASE.indexOf(curJu) !== -1) { already++; return; }
      bad++;
      rowReport.push({ 유형: '판별불가', 연번: row[0], 이름: row[cName], 현재값: cur, 표준: '중복장애', 주: curJu, 부: curBu, 비고: '중복장애인데 주장애 미입력/비표준 — 수동' });
      return;
    }
    const c = canonDisType_(cur);
    const willJu = c.canon === '중복장애' ? c.주 : '';
    const willBu = c.canon === '중복장애' ? c.부 : '';
    const changed = c.ok && (cur !== c.canon || curJu !== willJu || curBu !== willBu);
    if (!c.ok) {
      bad++;
      rowReport.push({ 유형: '판별불가', 연번: row[0], 이름: row[cName], 현재값: cur, 표준: c.canon || '', 주: c.주, 부: c.부, 비고: c.note });
    } else if (changed) {
      if (c.canon === '중복장애') dup++;
      ok++;
      rowReport.push({ 유형: c.canon === '중복장애' ? '중복분리' : '표준화', 연번: row[0], 이름: row[cName], 현재값: cur, 표준: c.canon, 주: willJu, 부: willBu, 비고: c.note });
      if (apply) { row[cType] = c.canon; row[cJu] = willJu; row[cBu] = willBu; }
    } else {
      already++;
    }
  });

  if (apply && ok) {
    mSh.getRange(2, cType + 1, wide.length, 1).setValues(wide.map(r => [r[cType]]));
    mSh.getRange(2, cJu + 1, wide.length, 1).setValues(wide.map(r => [r[cJu]]));
    mSh.getRange(2, cBu + 1, wide.length, 1).setValues(wide.map(r => [r[cBu]]));
    log_('normDisType', '장애유형 표준화 — 변경 ' + ok + ' (중복분리 ' + dup + ') / 판별불가 ' + bad);
  }

  const typeOrder = { '표준화': 0, '중복분리': 1, '판별불가': 2 };
  rowReport.sort((a, b) => (typeOrder[a.유형] - typeOrder[b.유형]) || (Number(a.연번) - Number(b.연번)));
  const report = {
    적용: !!apply,
    집계: { 검사행: nM, 변경대상: ok, 중복분리: dup, 이미표준: already, 판별불가: bad },
    점검행: rowReport,
    적용결과: apply ? { 변경: ok } : 'applyDisabilityType() 로 실행하면 변경대상이 반영됩니다',
  };
  Logger.log(JSON.stringify(Object.assign({}, report, { 점검행: '(' + rowReport.length + '행 — listBadDisType() 로 _점검_장애유형 탭 확인)' }), null, 2));
  return report;
}

// ---- 일회성 복구 (@35 applyDisabilityType 부작용) ----
// @35 는 주/부장애를 "장애유형 바로 뒤" 위치로 계산해서, 실제로는 중복장애 행의
//   주장애 → '최초등록일' 칸,  부장애 → '수정일시' 칸  에 이름을 잘못 썼다.
// 복구: 헤더 이름 기준으로
//   (1) 중복장애 행의 최초등록일/수정일시 칸에서 표준 장애명을 찾아 주장애/부장애 칸으로 이동
//   (2) 날짜가 아닌 최초등록일/수정일시를 정상 날짜로 되돌림 (원본은 전부 2026-09-09 import 값)
// 컬럼 물리 순서와 무관하게 동작한다.
function recoverDisTypeMisplace() {
  const sh = getSS_().getSheetByName(MASTER);
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(v => String(v).trim());
  const col = h => head.indexOf(h) + 1;
  ['장애유형', '주장애', '부장애', '최초등록일', '수정일시'].forEach(h => {
    if (!col(h)) throw new Error('컬럼 없음: ' + h + ' — 먼저 setup() 실행');
  });
  const n = sh.getLastRow() - 1;
  if (n <= 0) return '데이터 없음';
  const rd = h => sh.getRange(2, col(h), n, 1).getValues();
  const type = rd('장애유형'), ju = rd('주장애'), bu = rd('부장애'), reg = rd('최초등록일'), mod = rd('수정일시');
  const today = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd');
  const isDate = x => (x instanceof Date) || /^\d{4}[-.\/]\d{1,2}[-.\/]\d{1,2}/.test(String(x).trim());
  let mj = 0, mb = 0, df = 0;
  for (let i = 0; i < n; i++) {
    if (String(type[i][0]).trim() === '중복장애') {
      const a = String(reg[i][0]).trim(), b = String(mod[i][0]).trim();
      if (!String(ju[i][0]).trim() && DIS_BASE.indexOf(a) !== -1) { ju[i][0] = a; mj++; }
      if (!String(bu[i][0]).trim() && DIS_BASE.indexOf(b) !== -1) { bu[i][0] = b; mb++; }
    }
    if (!isDate(reg[i][0])) { reg[i][0] = '2026-09-09'; df++; }
    if (!isDate(mod[i][0])) { mod[i][0] = today; }
  }
  sh.getRange(2, col('주장애'), n, 1).setValues(ju);
  sh.getRange(2, col('부장애'), n, 1).setValues(bu);
  sh.getRange(2, col('최초등록일'), n, 1).setValues(reg);
  sh.getRange(2, col('수정일시'), n, 1).setValues(mod);
  const rep = { 주장애복구: mj, 부장애복구: mb, 날짜복구행: df };
  log_('recoverDisType', JSON.stringify(rep));
  Logger.log(JSON.stringify(rep, null, 2));
  return rep;
}

// ============================================================
// 이용인번호 정정 (사람↔번호가 잘못 붙은 마스터 행 바로잡기)
// ============================================================
// 편집기에서:
//   startNoCorrection()   → '_정정_이용인번호' 탭을 (비어있으면) 만든다. 여기에 정정할 행을 입력.
//                           컬럼: 연번 | 현재번호 | 정정번호 | 이름(참고) | 결과
//                           - 연번: 이용인마스터의 그 사람 연번 (필수)
//                           - 현재번호: 지금 잘못 붙어있는 번호 (비워두면 마스터 값 사용)
//                           - 정정번호: 올바른 이용인번호 (필수)
//   checkNoCorrection()   → 검증만. 각 행 '결과' 열에 판정 기록. (아무것도 안 고침)
//   applyNoCorrection()   → 이용인마스터 그 행의 이용인번호 + 대기명단의 해당 행 전부를 정정번호로 바꾼다.
// 정정번호가 이미 다른 마스터 행에 있으면 "병합필요"로 표시하고 건너뜀 → 적용 후 checkIyonginNo()/mergeConflictNumbers() 참고.
const CORRECTION_TAB = '_정정_이용인번호';
function startNoCorrection() {
  const ss = getSS_();
  let sh = ss.getSheetByName(CORRECTION_TAB);
  if (sh && sh.getLastRow() > 1) return { 상태: '이미 있음 (내용 유지)', 행수: sh.getLastRow() - 1 };
  if (!sh) sh = ss.insertSheet(CORRECTION_TAB);
  sh.clear();
  sh.getRange(1, 1, 1, 5).setValues([['연번', '현재번호', '정정번호', '이름(참고)', '결과']]).setFontWeight('bold');
  sh.setFrozenRows(1);
  return { 상태: '생성됨', 안내: CORRECTION_TAB + ' 탭에 정정할 행(연번·정정번호 필수)을 입력한 뒤 checkNoCorrection() 실행' };
}
function checkNoCorrection() { return noCorrection_(false); }
function applyNoCorrection() { return noCorrection_(true); }

// 이용인마스터 ↔ 대기명단 연동 점검 (읽기 전용).
//   대기_고아행: 대기명단에 있는데 그 이용인번호의 마스터 행이 없음 (연동 끊김 — 문제)
//   중복_마스터번호: 같은 이용인번호가 마스터에 2행 이상
//   마스터_대기없음: 마스터에 있는데 대기 내역이 하나도 없는 사람 (보통 있으면 안 됨)
function checkMasterWaitLink() {
  const mRows = rows_(MASTER);
  const wRows = rows_(WAIT);
  const mByNo = {};
  mRows.forEach(r => { const k = String(r['이용인번호']).trim(); if (k) (mByNo[k] = mByNo[k] || []).push(r['이름'] || '(무명)'); });
  const wByNo = {};
  wRows.forEach(r => { const k = String(r['이용인번호']).trim(); if (k) wByNo[k] = (wByNo[k] || 0) + 1; });

  const dupNo = Object.keys(mByNo).filter(k => mByNo[k].length > 1).map(k => k + ' ×' + mByNo[k].length + ' [' + mByNo[k].join(' / ') + ']');
  const orphan = Object.keys(wByNo).filter(k => !mByNo[k]).map(k => k + ' (대기 ' + wByNo[k] + '행)');
  const noWait = Object.keys(mByNo).filter(k => !wByNo[k]);
  const blankM = mRows.filter(r => !String(r['이용인번호']).trim()).length;
  const blankW = wRows.filter(r => !String(r['이용인번호']).trim()).length;

  const rep = {
    마스터행: mRows.length,
    대기행: wRows.length,
    고유_이용인번호_마스터: Object.keys(mByNo).length,
    고유_이용인번호_대기: Object.keys(wByNo).length,
    '★대기_고아행(마스터에 번호 없음)': orphan.length ? orphan : '없음 ✅',
    '★중복_마스터번호': dupNo.length ? dupNo : '없음 ✅',
    마스터인데_대기없음_수: noWait.length,
    마스터인데_대기없음_예시: noWait.slice(0, 40),
    빈이용인번호_마스터: blankM,
    빈이용인번호_대기: blankW,
  };
  Logger.log(JSON.stringify(rep, null, 2));
  return rep;
}

function noCorrection_(apply) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  assertMasterLayout_();
  const sh = ss.getSheetByName(CORRECTION_TAB);
  if (!sh || sh.getLastRow() < 2) throw new Error(CORRECTION_TAB + ' 탭이 없거나 비어 있습니다. startNoCorrection() 후 행을 입력하세요.');

  const cNo = MASTER_COLS.indexOf('이용인번호'), cName = MASTER_COLS.indexOf('이름'), cMod = MASTER_COLS.indexOf('수정일시');
  const cWNo = WAIT_COLS.indexOf('이용인번호'), cWArea = WAIT_COLS.indexOf('치료영역'),
    cWStatus = WAIT_COLS.indexOf('대기상태'), cWDate = WAIT_COLS.indexOf('대기일자'), cWReg = WAIT_COLS.indexOf('등록일시');
  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const nW = Math.max(wSh.getLastRow() - 1, 0);
  const mWide = mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues();
  const wWide = nW ? wSh.getRange(2, 1, nW, WAIT_COLS.length).getValues() : [];
  const byYb = {}, byNo = {};
  mWide.forEach((r, i) => {
    byYb[String(r[0]).trim()] = i;
    const k = String(r[cNo]).trim();
    (byNo[k] = byNo[k] || []).push(i);
  });

  const cv = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues();
  const outStatus = [];
  const mDel = {}, wDel = {};          // 삭제할 물리행(마스터/대기) 집합
  let mRename = 0, wRename = 0, mDrop = 0, wDrop = 0, done = 0, mergeDone = 0;

  for (let i = 0; i < cv.length; i++) {
    const yb = String(cv[i][0]).trim();
    const curGiven = String(cv[i][1]).trim();
    const fix = canonIyongin_(cv[i][2]);
    if (!yb && !curGiven && !cv[i][2]) { outStatus.push(['']); continue; }
    if (!yb) { outStatus.push(['✗ 연번 없음']); continue; }
    const mi = byYb[yb];
    if (mi === undefined) { outStatus.push(['✗ 그 연번의 마스터 행 없음']); continue; }
    const mr = mWide[mi];
    const curActual = String(mr[cNo]).trim();
    const myName = String(mr[cName]).trim();
    if (!fix.ok) { outStatus.push(['✗ 정정번호 형식 오류: ' + cv[i][2]]); continue; }
    if (curGiven && curGiven !== curActual) { outStatus.push(['✗ 현재번호 불일치 (탭:' + curGiven + ' / 마스터:' + curActual + ')']); continue; }
    if (curActual === fix.canon) { outStatus.push(['— 이미 ' + fix.canon]); continue; }

    const wHits = [];
    wWide.forEach((wr, wi) => { if (String(wr[cWNo]).trim() === curActual) wHits.push(wi); });
    const targets = (byNo[fix.canon] || []).filter(ti => ti !== mi);

    // --- (A) 정정번호가 비어있음 → 단순 개명 ---
    if (targets.length === 0) {
      const tag = (myName ? myName + ' ' : '') + curActual + ' → ' + fix.canon + ' (대기 ' + wHits.length + '행)';
      if (apply) {
        mSh.getRange(mi + 2, cNo + 1).setValue(fix.canon);
        mSh.getRange(mi + 2, cMod + 1).setValue(new Date());
        mRename++;
        wHits.forEach(wi => { wSh.getRange(wi + 2, cWNo + 1).setValue(fix.canon); wWide[wi][cWNo] = fix.canon; wRename++; });
        done++;
        outStatus.push(['✓ 정정완료: ' + tag]);
      } else {
        outStatus.push(['○ 정정예정: ' + tag]);
      }
      continue;
    }

    // --- (B) 정정번호가 이미 있음 → 병합 ---
    if (targets.length > 1) { outStatus.push(['⚠️ 정정번호 ' + fix.canon + ' 가 마스터에 2행 이상 — 먼저 그 번호부터 정리 필요']); continue; }
    const tName = String(mWide[targets[0]][cName]).trim();
    if (tName && myName && tName !== myName) {
      outStatus.push(['⚠️ 정정번호 ' + fix.canon + ' 의 주인 이름이 다름 (' + tName + ') — 수동확인']);
      continue;
    }
    // 병합: curActual 대기행을 fix.canon 으로 이관 + curActual 마스터행 삭제 + 영역·상태 중복 대기 정리
    const keepNo = fix.canon;
    // 대기 이관 후 중복 제거 대상 계산 (targets[0] 의 기존 fix.canon 대기 + 이관될 wHits)
    const merged = wWide
      .map((wr, wi) => ({ wi: wi, no: String(wr[cWNo]).trim() }))
      .filter(x => x.no === keepNo || x.no === curActual)
      .map(x => x.wi);
    // 그룹: 치료영역|대기상태 → 대기일자,등록일시 빠른 것 유지
    const grp = {};
    merged.forEach(wi => {
      const k = String(wWide[wi][cWArea]).trim() + '|' + String(wWide[wi][cWStatus]).trim();
      (grp[k] = grp[k] || []).push(wi);
    });
    const dropWi = [];
    Object.keys(grp).forEach(k => {
      const arr = grp[k];
      if (arr.length < 2) return;
      arr.sort((a, b) => (ymd_(wWide[a][cWDate]).localeCompare(ymd_(wWide[b][cWDate])))
        || (new Date(wWide[a][cWReg]) - new Date(wWide[b][cWReg])));
      arr.slice(1).forEach(wi => dropWi.push(wi));
    });
    const tag = myName + ' [연번' + yb + '/' + curActual + '] 삭제 → 대기 ' + wHits.length + '행을 ' + keepNo + '(연번' + mWide[targets[0]][0] + ')로 이관, 영역중복 대기 ' + dropWi.length + '행 삭제';
    if (apply) {
      wHits.forEach(wi => {
        if (dropWi.indexOf(wi) !== -1) return;
        wSh.getRange(wi + 2, cWNo + 1).setValue(keepNo); wWide[wi][cWNo] = keepNo; wRename++;
      });
      dropWi.forEach(wi => { wDel[wi + 2] = 1; wWide[wi][cWNo] = '__DEL__'; wDrop++; });
      mDel[mi + 2] = 1; mDrop++;
      mergeDone++; done++;
      outStatus.push(['✓ 병합완료: ' + tag]);
    } else {
      outStatus.push(['○ 병합예정: ' + tag]);
    }
  }

  // 삭제 실행 (물리행 내림차순) + 연번 재정렬
  if (apply && (Object.keys(wDel).length || Object.keys(mDel).length)) {
    Object.keys(wDel).map(Number).sort((a, b) => b - a).forEach(r => wSh.deleteRow(r));
    Object.keys(mDel).map(Number).sort((a, b) => b - a).forEach(r => mSh.deleteRow(r));
    renumber_(mSh); renumber_(wSh);
  }

  sh.getRange(2, 5, outStatus.length, 1).setValues(outStatus);
  if (apply && done) log_('noCorrection', done + '건 (단순정정 ' + (done - mergeDone) + ' / 병합 ' + mergeDone + ') — 마스터삭제 ' + mDrop + ' / 대기삭제 ' + wDrop);
  const rep = {
    적용: !!apply, 처리대상: cv.length,
    정정_또는_병합: apply ? done : outStatus.filter(s => s[0].indexOf('○') === 0).length,
    병합건: mergeDone,
    마스터개명: mRename, 대기개명: wRename, 마스터삭제: mDrop, 대기삭제: wDrop,
    수동확인: outStatus.filter(s => s[0].indexOf('⚠') === 0).length,
    오류: outStatus.filter(s => s[0].indexOf('✗') === 0).length,
    안내: apply ? '완료' : 'applyNoCorrection() 로 실행',
  };
  Logger.log(JSON.stringify(rep, null, 2));
  return rep;
}

// ============================================================
// 동명이인 중복등록 병합 — 주서윤 (2026-10-02, 팀장님 요청: 미등록→지적장애,
// 생년월일 2020-12-16→2020-11-16 보정 + 오늘 재등록분으로 통합, 대기 전행 유지(중복 제거 없음)).
// KEEP = 최초등록일이 오늘인 행, MERGE_FROM = 그 외 행. 이름이 '주서윤'인 마스터 행이
// 정확히 2개가 아니거나 오늘 등록행을 하나로 특정 못하면 아무것도 바꾸지 않고 상태만 보고한다.
function checkSeoyunMerge() { return seoyunMerge_(false); }
function applySeoyunMerge() { return seoyunMerge_(true); }

function seoyunMerge_(apply) {
  const ss = getSS_();
  const mSh = ss.getSheetByName(MASTER);
  const wSh = ss.getSheetByName(WAIT);
  assertMasterLayout_();
  const cNo = MASTER_COLS.indexOf('이용인번호'), cName = MASTER_COLS.indexOf('이름'),
    cDob = MASTER_COLS.indexOf('생년월일'), cDis = MASTER_COLS.indexOf('장애유형'),
    cReg = MASTER_COLS.indexOf('최초등록일'), cMod = MASTER_COLS.indexOf('수정일시');
  const cWNo = WAIT_COLS.indexOf('이용인번호');
  const cWArea = WAIT_COLS.indexOf('치료영역'), cWStatus = WAIT_COLS.indexOf('대기상태'), cWDate = WAIT_COLS.indexOf('대기일자');

  const nM = Math.max(mSh.getLastRow() - 1, 0);
  const mWide = mSh.getRange(2, 1, nM, MASTER_COLS.length).getValues();
  const hits = [];
  mWide.forEach((r, i) => { if (String(r[cName]).trim() === '주서윤') hits.push(i); });

  if (hits.length !== 2) {
    return {
      오류: '주서윤 마스터 행이 ' + hits.length + '개 발견됨 (2개여야 병합 가능)',
      발견행: hits.map(i => ({ 연번: mWide[i][0], 이용인번호: mWide[i][cNo], 생년월일: ymd_(mWide[i][cDob]), 장애유형: mWide[i][cDis], 최초등록일: ymd_(mWide[i][cReg]) })),
    };
  }

  const today = ymd_(new Date());
  const d0 = ymd_(mWide[hits[0]][cReg]), d1 = ymd_(mWide[hits[1]][cReg]);
  let keepI, oldI;
  if (d0 === today && d1 !== today) { keepI = hits[0]; oldI = hits[1]; }
  else if (d1 === today && d0 !== today) { keepI = hits[1]; oldI = hits[0]; }
  else {
    return {
      오류: '오늘(' + today + ') 등록 기준으로 KEEP행을 하나로 특정 못함 — 수동 확인 필요',
      행1: { 연번: mWide[hits[0]][0], 이용인번호: mWide[hits[0]][cNo], 최초등록일: d0 },
      행2: { 연번: mWide[hits[1]][0], 이용인번호: mWide[hits[1]][cNo], 최초등록일: d1 },
    };
  }

  const keepNo = String(mWide[keepI][cNo]).trim();
  const oldNo = String(mWide[oldI][cNo]).trim();

  const nW = Math.max(wSh.getLastRow() - 1, 0);
  const wWide = nW ? wSh.getRange(2, 1, nW, WAIT_COLS.length).getValues() : [];
  const oldWaitRows = [];
  wWide.forEach((r, i) => { if (String(r[cWNo]).trim() === oldNo) oldWaitRows.push(i); });

  const curDis = String(mWide[keepI][cDis]).trim();
  const curDob = ymd_(mWide[keepI][cDob]);
  const fixes = [];
  if (curDis !== '지적장애') fixes.push('장애유형: ' + (curDis || '(빈값)') + ' → 지적장애');
  if (curDob !== '2020-11-16') fixes.push('생년월일: ' + curDob + ' → 2020-11-16');

  const report = {
    KEEP: { 연번: mWide[keepI][0], 이용인번호: keepNo, 현재생년월일: curDob, 현재장애유형: curDis || '(빈값)' },
    MERGE_FROM삭제예정: { 연번: mWide[oldI][0], 이용인번호: oldNo, 생년월일: ymd_(mWide[oldI][cDob]), 장애유형: String(mWide[oldI][cDis]).trim() || '(빈값)' },
    적용할_수정: fixes.length ? fixes : ['없음 (이미 지적장애/2020-11-16)'],
    이관할_대기행수: oldWaitRows.length,
    이관할_대기행_상세: oldWaitRows.map(i => ({ 치료영역: wWide[i][cWArea], 대기상태: wWide[i][cWStatus], 대기일자: ymd_(wWide[i][cWDate]) })),
  };

  if (!apply) { report.안내 = '내용 확인 후 applySeoyunMerge() 로 실행하면 적용됩니다.'; Logger.log(JSON.stringify(report, null, 2)); return report; }

  mSh.getRange(keepI + 2, cDis + 1).setValue('지적장애');
  mSh.getRange(keepI + 2, cDob + 1).setValue('2020-11-16');
  mSh.getRange(keepI + 2, cMod + 1).setValue(new Date());
  oldWaitRows.forEach(i => { wSh.getRange(i + 2, cWNo + 1).setValue(keepNo); });
  mSh.deleteRow(oldI + 2);
  renumber_(mSh);
  log_('seoyunMerge', '주서윤 ' + oldNo + ' → ' + keepNo + ' 병합, 대기 ' + oldWaitRows.length + '행 이관(전건 유지), 장애유형→지적장애/생년월일→2020-11-16 보정');
  report.결과 = '완료';
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

// ===================================================================================
// 2026-11-04 감각통합·스마트시지각 → 작업 통합 (편집기에서 실행)
//   checkMergeOtArea()  : 미리보기만. '_점검_작업통합' 탭에 행별 처리안을 적는다. 데이터는 그대로.
//   applyMergeOtArea()  : 실행. 먼저 대상 행 전부를 '_백업_작업통합' 탭에 복사한 뒤
//      - 같은 사람이 이미 '작업' 대기건(상태 무관)을 갖고 있으면 → 그 행 삭제(중복)
//      - 작업 대기건이 없으면 → 치료영역만 '작업'으로 바꿔 대기를 이어감(대기일자·상태 그대로)
//      - 같은 사람이 감각통합·스마트시지각 둘 다 있고 작업은 없으면 → 대기일자가 빠른 1건만 작업으로, 나머지 삭제
// ===================================================================================
function checkMergeOtArea() { return mergeOtArea_(false); }
function applyMergeOtArea() { return mergeOtArea_(true); }

function mergeOtArea_(apply) {
  if (apply) requireAdmin_();
  const ss = getSS_();
  const wSh = ss.getSheetByName(WAIT);
  const n = wSh.getLastRow() - 1;
  if (n <= 0) return '대기명단이 비어 있음';
  const vals = wSh.getRange(2, 1, n, WAIT_COLS.length).getValues();
  const c = (name) => WAIT_COLS.indexOf(name);
  const cNo = c('이용인번호'), cArea = c('치료영역'), cDate = c('대기일자'), cStat = c('대기상태');
  const OLD = Object.keys(MERGED_AREAS);

  const hasOt = {};                                   // 이용인번호 → 작업 대기건 있음
  vals.forEach(r => { if (String(r[cArea]).trim() === '작업') hasOt[String(r[cNo]).trim()] = true; });

  const targets = [];                                 // {i, no, area, date, stat}
  vals.forEach((r, i) => {
    const a = String(r[cArea]).trim();
    if (OLD.indexOf(a) !== -1) targets.push({ i: i, no: String(r[cNo]).trim(), area: a, date: r[cDate], stat: String(r[cStat]).trim() });
  });
  // 작업이 없는 사람: 대기일자 빠른 1건만 작업으로 이동
  const keepFor = {};
  targets.filter(t => !hasOt[t.no]).forEach(t => {
    const k = keepFor[t.no];
    const d = t.date instanceof Date ? t.date.getTime() : Infinity;
    if (!k || d < k.d) keepFor[t.no] = { i: t.i, d: d };
  });
  targets.forEach(t => {
    if (hasOt[t.no]) t.plan = '삭제(작업 대기건 이미 있음)';
    else if (keepFor[t.no].i === t.i) t.plan = '작업으로 이동';
    else t.plan = '삭제(같은 사람의 다른 건을 작업으로 이동)';
  });

  // 미리보기 탭
  const nameOf = {};
  rows_(MASTER).forEach(m => nameOf[String(m['이용인번호']).trim()] = m['이름']);
  const tabName = '_점검_작업통합';
  const tab = ss.getSheetByName(tabName) || ss.insertSheet(tabName);
  tab.clear();
  const out = [['대기명단 행', '이용인번호', '이름', '기존 영역', '대기상태', '대기일자', '처리안']];
  targets.forEach(t => out.push([t.i + 2, t.no, nameOf[t.no] || '', t.area, t.stat, ymd_(t.date), t.plan]));
  tab.getRange(1, 1, out.length, out[0].length).setValues(out);

  const cnt = { 대상: targets.length, 작업으로이동: targets.filter(t => t.plan === '작업으로 이동').length };
  cnt.삭제 = cnt.대상 - cnt.작업으로이동;
  if (!apply) {
    cnt.안내 = "'" + tabName + "' 탭 확인 후 applyMergeOtArea() 를 실행하면 적용됩니다.";
    Logger.log(JSON.stringify(cnt, null, 2)); return cnt;
  }

  // 백업 (원본 행 전체 + 처리안)
  const bkName = '_백업_작업통합';
  const bk = ss.getSheetByName(bkName) || ss.insertSheet(bkName);
  bk.clear();
  const bkRows = [WAIT_COLS.concat(['처리안', '백업일시'])];
  targets.forEach(t => bkRows.push(vals[t.i].concat([t.plan, new Date()])));
  bk.getRange(1, 1, bkRows.length, bkRows[0].length).setValues(bkRows);

  // 이동
  targets.filter(t => t.plan === '작업으로 이동').forEach(t => wSh.getRange(t.i + 2, cArea + 1).setValue('작업'));
  // 삭제 (아래 행부터)
  targets.filter(t => t.plan !== '작업으로 이동').map(t => t.i).sort((a, b) => b - a)
    .forEach(i => wSh.deleteRow(i + 2));
  renumber_(wSh);
  log_('mergeOtArea', '감각통합·스마트시지각→작업 통합: 이동 ' + cnt.작업으로이동 + '건, 삭제 ' + cnt.삭제 + '건 (백업 탭 ' + bkName + ')');
  cnt.결과 = '완료'; cnt.백업 = bkName;
  Logger.log(JSON.stringify(cnt, null, 2));
  return cnt;
}
