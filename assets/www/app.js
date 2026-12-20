/* 智能家居控制中心 —— 前端逻辑 */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const content = $('#content');

let states = {};           // entity_id -> entity object
let registry = { areas: [], devices: [], entities: [] };
let haConfig = {};
let currentView = 'overview';
let currentRoom = 'all';
let ws = null;
let dragging = false;

/* 运行模式：standalone = APK 内置页面，API 经 JS 桥直连 HA（不依赖电脑服务） */
const STANDALONE = !!(window.AndroidHub && window.AndroidHub.isStandalone && window.AndroidHub.isStandalone());

/* APK 模式下把 /api/* 的 fetch 透明转发给原生 HA 桥，其余前端代码保持不变 */
if (STANDALONE && window.AndroidHub.apiCall){
  window.fetch = function(url, opts){
    opts = opts || {};
    const method = (opts.method || 'GET').toUpperCase();
    const body = typeof opts.body === 'string' ? opts.body : '';
    return new Promise((resolve, reject) => {
      try{
        const raw = window.AndroidHub.apiCall(method, url, body);
        const res = JSON.parse(raw);
        const text = res.body || '';
        resolve({
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          text: () => Promise.resolve(text),
          json: () => Promise.resolve(text ? JSON.parse(text) : {})
        });
      }catch(e){ reject(e); }
    });
  };
}

const CTRL_DOMAINS = new Set(['light','switch','fan','climate','cover','media_player','water_heater','humidifier','button','number','select','remote','input_boolean']);
const ROOM_ORDER = ['客厅','卧室','次卧','电脑房','厨房','浴室','其他'];

/* ---------- helpers ---------- */
function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function icon(id, cls=''){ return `<svg class="${cls}"><use href="#i-${id}"/></svg>`; }

function normalizeArea(name){
  const n = (name || '').trim();
  const map = { 'Living Room':'客厅','Kitchen':'厨房','Bedroom':'卧室' };
  return map[n] || n || '其他';
}
const deviceById = {};
const areaByDevice = {};
function buildLookups(){
  for (const d of registry.devices){
    deviceById[d.id] = d;
    areaByDevice[d.id] = normalizeArea((registry.areas.find(a => a.area_id === d.area_id) || {}).name);
  }
}
function roomOf(e){
  const er = registry.entities.find(x => x.entity_id === e.entity_id);
  if (er){
    if (er.area_id){ const a = registry.areas.find(a => a.area_id === er.area_id); if (a) return normalizeArea(a.name); }
    if (er.device_id && areaByDevice[er.device_id]) return areaByDevice[er.device_id];
  }
  if (e.attributes && e.attributes.area) return normalizeArea(e.attributes.area);
  return '其他';
}
function friendly(e){ return e.attributes?.friendly_name || e.entity_id; }

/* 属性参数/状态英译中（设备名称本身保留） */
const TERM_ZH = {
  'quick-cool-enable':'快速制冷', 'ac-function ac-mode':'空调模式', 'ac-function':'空调功能',
  'Environment Indoor Temperature':'室内环境温度', 'Relative Humidity':'相对湿度',
  'Electric Current':'电流', 'Electric Power':'电功率', 'Power Cost Month':'月用电量',
  'Power Cost Today':'今日用电量', 'Battery Level':'电池电量', 'Low Battery':'低电量',
  'Contact State':'门窗状态', 'Magnet Sensor':'磁吸传感器', 'Motion Sensor':'人体传感器',
  'Illumination Sensor Illumination':'光照传感器照度', 'Indicator Light':'指示灯', 'Indicator-light':'指示灯',
  'Left Switch Service':'左路开关', 'Right Switch Service':'右键开关', 'Middle Switch Service':'中键开关',
  'USB Switch Status':'USB开关状态', 'Switch Status':'开关状态', 'Physical Control Locked':'物理锁定',
  'Vertical Swing':'上下扫风', 'Air Conditioner':'空调', 'Water Heater':'热水器',
  'Play Control':'播放控制', 'IR TV Control':'电视红外控制', 'IR STB Control':'机顶盒红外控制',
  'Speaker Volume':'扬声器音量', 'Fan Level':'风速', 'Countdown Countdown Time':'倒计时',
  'Cancel Cooking':'取消烹饪', 'Scene History':'场景历史', 'Charging State':'充电状态',
  'Tank Full':'水箱满', 'PM2.5 Density':'PM2.5浓度', 'Stop Alarm':'停止闹钟',
  'Clock Switch Status':'时钟开关状态', 'Play Music':'播放音乐', 'Wake Up':'唤醒',
  'Heating State':'加热状态', 'Temperature':'温度', 'Humidity':'湿度', 'Illumination':'照度',
  'Brightness':'亮度', 'Voltage':'电压', 'Energy Month':'月用电', 'Energy Today':'今日用电',
  'Dehumidifier':'除湿机', 'Heater':'电暖器', 'Indicator':'指示灯', 'Alarm':'报警',
  'Countdown':'倒计时', 'keycodes':'按键码', 'Timestamp':'时间戳', 'Event':'事件',
  'Message':'消息', 'Light':'灯光', 'Switch':'开关', 'Power':'功率', 'Info':'信息',
  'Left':'左路', 'Right':'右路', 'Middle':'中路', 'Bttery Level':'电池电量',
  'Status':'状态', 'Service':'服务', 'Timer':'定时', 'Sleep':'睡眠',
  'Toggle':'切换', 'Off':'关闭', 'On':'开启'
};
const TERM_RE = new RegExp(
  '\\b(' + Object.keys(TERM_ZH).sort((a,b)=>b.length-a.length).map(k=>k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|') + ')\\b',
  'gi'
);
function translateText(s){
  return String(s ?? '').replace(TERM_RE, m => TERM_ZH[m.toLowerCase()] || TERM_ZH[m] || m);
}
function cleanName(e){
  let n = friendly(e);
  n = n.replace(/\s+(Light|Switch|Power|Electric|Air Conditioner|Indicator[- ]?light|Indicator Light|Switch Status|Heater|Water Heater|Dehumidifier|Play Control|IR TV Control|IR STB Control|CO?₂?|Countdown Countdown Time)$/gi,'').trim();
  n = translateText(n).trim();
  return n || translateText(friendly(e));
}
const STATE_ZH = {on:'开启',off:'关闭',cool:'制冷',heat:'制热',auto:'自动',dry:'除湿',fan_only:'送风',heat_cool:'自动',
  idle:'待机',playing:'播放中',paused:'已暂停',unknown:'未知',unavailable:'不可用',removed:'已移除',
  'not charging':'未充电',charging:'充电中',strong:'强光',below_horizon:'夜间',above_horizon:'白天',
  rainy:'雨',sunny:'晴',cloudy:'多云',clear:'晴',snowy:'雪',fog:'雾'};
function stateZh(s){ return STATE_ZH[s] || translateText(s); }
function isOn(e){
  const s = e.state;
  const d = e.entity_id.split('.')[0];
  if (d === 'climate' || d === 'water_heater') return s !== 'off' && s !== 'unavailable' && s !== 'unknown';
  if (d === 'media_player') return s === 'playing' || s === 'idle' || s === 'paused';
  return s === 'on';
}
const NOISE = /(info|physical control locked|alarm|indicator|countdown|keycodes|scene history|message|timestamp|backup|sun next|vertical swing|quick.cool|ac.function|switch status)/i;
function isNoise(e){
  if (NOISE.test(friendly(e))) return true;
  if (e.entity_id.startsWith('button.') && e.entity_id.endsWith('_info')) return true;
  // 遥控器伴侣实体与 climate 重复，不单独展示
  if (e.entity_id.startsWith('remote.')) return true;
  return false;
}
function available(e){ return e.state !== 'unavailable'; }
function dur(e){ return e.state !== 'unavailable' && e.state !== 'unknown'; }

/* ---------- network ---------- */
async function callService(domain, service, data = {}){
  try{
    const r = await fetch(`/api/services/${domain}/${service}`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data)
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return true;
  }catch(err){ toast('控制失败：' + err.message, true); return false; }
}
function toast(msg, err=false){
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  el.innerHTML = icon(err ? 'bell' : 'check') + '<span>' + esc(msg) + '</span>';
  $('#toastWrap').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = '.3s'; setTimeout(() => el.remove(), 300); }, 2200);
}

/* ---------- card renderers ---------- */
function cardShell(e, iconName, body, extraClass=''){
  const on = isOn(e), un = !available(e);
  return `<div class="card ${on?'on':''} ${un?'unavailable':''} ${extraClass}" data-entity="${esc(e.entity_id)}">
    <div class="card-top"><div class="card-icon">${icon(iconName)}</div></div>
    <div class="card-name">${esc(cleanName(e))}</div>
    <div class="card-meta">${esc(friendly(e))}</div>
    ${body}
  </div>`;
}
function toggleBlock(e, label){
  return `<div class="card-foot"><button class="toggle ${isOn(e)?'on':''}" data-act="toggle" data-entity="${esc(e.entity_id)}" aria-label="开关"></button><span class="state-text">${label}</span></div>`;
}
function renderLight(e){
  const b = e.attributes.brightness != null ? Math.round(e.attributes.brightness / 255 * 100) : null;
  let body = toggleBlock(e, isOn(e) ? (b!=null ? `亮度 ${b}%` : '已开启') : '已关闭');
  if (b != null) body += `<input type="range" class="slider ${isOn(e)?'on':''}" min="1" max="100" value="${b}" data-act="brightness" data-entity="${esc(e.entity_id)}">`;
  const ct = e.attributes.color_temp_kelvin;
  if (ct && isOn(e)) body += `<div class="card-meta" style="margin-top:8px">色温 ${ct}K</div>`;
  return cardShell(e, 'light', body);
}
function renderSwitch(e){
  let sub = '';
  const power = findRelatedSensor(e, ['power','electric_power']);
  if (power && dur(power)) sub = `${Number(power.state).toFixed(1)}${power.attributes.unit_of_measurement||''}`;
  return cardShell(e, 'plug', toggleBlock(e, isOn(e) ? (sub ? `运行中 · ${sub}` : '已开启') : '已关闭'));
}
function findRelatedSensor(e, keys){
  const prefix = e.entity_id.replace(/\.[^.]+$/, '');
  return Object.values(states).find(s => s.entity_id.startsWith(prefix+'_') && keys.some(k => s.entity_id.includes(k)));
}
function renderClimate(e){
  const a = e.attributes;
  const cur = a.current_temperature;
  const tgt = a.temperature;
  let body = `<div class="card-foot"><span class="state-text">当前 <b style="color:var(--text);font-size:15px">${cur!=null?Number(cur).toFixed(1):'--'}°</b>${isOn(e)?` · ${esc(modeText(e.state))}`:' · 已关闭'}</span></div>`;
  if (tgt != null){
    body += `<div class="stepper"><button class="mini-btn" data-act="temp-down" data-entity="${esc(e.entity_id)}">${icon('minus')}</button>
      <span class="val">${Number(tgt).toFixed(1)}<small>°C</small></span>
      <button class="mini-btn" data-act="temp-up" data-entity="${esc(e.entity_id)}">${icon('plus')}</button></div>`;
  }
  const modes = (a.hvac_modes||[]).filter(m => m!=='off');
  if (modes.length){
    body += `<div class="chips">${modes.map(m=>`<button class="chip ${e.state===m?'active':''}" data-act="hvac" data-entity="${esc(e.entity_id)}" data-val="${m}">${modeText(m)}</button>`).join('')}
      <button class="chip ${e.state==='off'?'active':''}" data-act="hvac" data-entity="${esc(e.entity_id)}" data-val="off">关闭</button></div>`;
  }
  const fans = (a.fan_modes||[]);
  if (fans.length) body += `<div class="chips">${fans.map(f=>`<button class="chip ${a.fan_mode===f?'active':''}" data-act="fanmode" data-entity="${esc(e.entity_id)}" data-val="${f}">${fanText(f)}</button>`).join('')}</div>`;
  return cardShell(e, 'thermo', body);
}
function renderFan(e){
  let body = toggleBlock(e, isOn(e)?'运行中':'已关闭');
  if (e.attributes.percentage != null) body += `<input type="range" class="slider ${isOn(e)?'on':''}" min="0" max="100" value="${e.attributes.percentage}" data-act="fanpct" data-entity="${esc(e.entity_id)}">`;
  return cardShell(e, 'fan', body);
}
function renderMedia(e){
  let body = `<div class="card-foot"><span class="state-text">${esc(stateText(e.state))}</span></div>`;
  body += `<div class="card-actions"><button class="act-btn" data-act="playpause" data-entity="${esc(e.entity_id)}">${icon('play')} 播放/暂停</button></div>`;
  if (e.attributes.volume_level != null){
    body += `<input type="range" class="slider" min="0" max="100" value="${Math.round(e.attributes.volume_level*100)}" data-act="volume" data-entity="${esc(e.entity_id)}">`;
  }
  return cardShell(e, 'tv', body);
}
function stateText(s){ return stateZh(s); }
function modeText(m){ return ({cool:'制冷',heat:'制热',auto:'自动',dry:'除湿',fan_only:'送风',off:'关闭',heat_cool:'自动'})[m] || stateZh(m); }
function fanText(f){ return ({low:'低速',medium:'中速',high:'高速',auto:'自动',quiet:'静音'})[f] || stateZh(f); }
function renderCover(e){
  const p = e.attributes.current_position;
  let body = `<div class="card-actions">
    <button class="act-btn" data-act="cover-open" data-entity="${esc(e.entity_id)}">${icon('plus')} 打开</button>
    <button class="act-btn" data-act="cover-close" data-entity="${esc(e.entity_id)}">${icon('minus')} 关闭</button>
    <button class="act-btn" data-act="cover-stop" data-entity="${esc(e.entity_id)}">停止</button></div>`;
  if (p != null) body += `<input type="range" class="slider" min="0" max="100" value="${p}" data-act="cover-pos" data-entity="${esc(e.entity_id)}">`;
  return cardShell(e, 'curtain', body);
}
function renderWater(e){
  const t = e.attributes.temperature;
  let body = `<div class="card-foot"><span class="state-text">当前 ${e.attributes.current_temperature!=null?Number(e.attributes.current_temperature).toFixed(1)+'°':'--'} · ${esc(stateText(e.state))}</span></div>`;
  if (t!=null) body += `<div class="stepper"><button class="mini-btn" data-act="temp-down" data-entity="${esc(e.entity_id)}">${icon('minus')}</button><span class="val">${Number(t).toFixed(1)}<small>°C</small></span><button class="mini-btn" data-act="temp-up" data-entity="${esc(e.entity_id)}">${icon('plus')}</button></div>`;
  return cardShell(e, 'water', body);
}
function renderHumidifier(e){
  let body = toggleBlock(e, isOn(e)?'运行中':'已关闭');
  if (e.attributes.humidity!=null) body += `<div class="card-meta" style="margin-top:8px">目标湿度 ${e.attributes.humidity}%</div>`;
  return cardShell(e, 'drop', body);
}
function renderNumber(e){
  const a = e.attributes;
  const mn = a.min ?? 0, mx = a.max ?? 100, st = a.step ?? 1;
  const body = `<div class="stepper"><button class="mini-btn" data-act="num-down" data-entity="${esc(e.entity_id)}">${icon('minus')}</button>
    <span class="val">${esc(e.state)}<small>${esc(a.unit_of_measurement||'')}</small></span>
    <button class="mini-btn" data-act="num-up" data-entity="${esc(e.entity_id)}">${icon('plus')}</button></div>
    <div class="card-meta" style="margin-top:6px">范围 ${mn}–${mx}${a.unit_of_measurement||''}</div>`;
  return cardShell(e, 'sensor', body);
}
function renderSelect(e){
  const opts = e.attributes.options || [];
  const body = `<div class="chips">${opts.map(o=>`<button class="chip ${e.state===o?'active':''}" data-act="select-opt" data-entity="${esc(e.entity_id)}" data-val="${esc(o)}">${esc(o)}</button>`).join('')}</div>`;
  return cardShell(e, 'settings', body);
}
function renderButton(e){
  const body = `<div class="card-actions"><button class="act-btn" data-act="press" data-entity="${esc(e.entity_id)}">${icon('play')} 执行</button></div>`;
  return cardShell(e, 'scene', body, 'scene-card');
}
function renderRemote(e){ return cardShell(e, 'thermo', toggleBlock(e, isOn(e)?'已连接':'已断开')); }
function renderCard(e){
  const d = e.entity_id.split('.')[0];
  try{
    switch(d){
      case 'light': return renderLight(e);
      case 'switch': case 'input_boolean': return renderSwitch(e);
      case 'climate': return renderClimate(e);
      case 'fan': return renderFan(e);
      case 'media_player': return renderMedia(e);
      case 'cover': return renderCover(e);
      case 'water_heater': return renderWater(e);
      case 'humidifier': return renderHumidifier(e);
      case 'number': return renderNumber(e);
      case 'select': return renderSelect(e);
      case 'button': return renderButton(e);
      case 'remote': return renderRemote(e);
      default: return cardShell(e, 'plug', toggleBlock(e, e.state));
    }
  }catch(err){ console.warn('render error', e.entity_id, err); return ''; }
}

/* ---------- views ---------- */
function controlEntities(){
  return Object.values(states).filter(e => CTRL_DOMAINS.has(e.entity_id.split('.')[0]) && !isNoise(e) && available(e));
}
function groupedByRoom(list){
  const g = {};
  for (const e of list){ const r = roomOf(e); (g[r] = g[r] || []).push(e); }
  const ordered = {};
  for (const r of ROOM_ORDER) if (g[r]) ordered[r] = g[r];
  for (const r of Object.keys(g)) if (!ordered[r]) ordered[r] = g[r];
  return ordered;
}
function roomFilterBar(){
  const rooms = Object.keys(groupedByRoom(controlEntities()));
  return `<div class="room-tabs">
    <button class="room-tab ${currentRoom==='all'?'active':''}" data-act="room" data-val="all">全部房间</button>
    ${rooms.map(r=>`<button class="room-tab ${currentRoom===r?'active':''}" data-act="room" data-val="${esc(r)}">${esc(r)}</button>`).join('')}
  </div>`;
}
function computeStats(){
  const ctrls = controlEntities();
  const lights = ctrls.filter(e=>e.entity_id.startsWith('light.') && isOn(e));
  const onCount = ctrls.filter(e=>isOn(e)).length;
  const temps = Object.values(states).filter(e=>e.entity_id.includes('_temperature') && /^\d/.test(e.state) && (e.attributes.unit_of_measurement||'').includes('°')).map(e=>Number(e.state));
  const avgTemp = temps.length ? (temps.reduce((a,b)=>a+b,0)/temps.length).toFixed(1) : '--';
  const powerSensors = Object.values(states).filter(e=>/(power|electric_power)/i.test(e.entity_id) && /^\d/.test(e.state) && !/cost/i.test(e.entity_id));
  const totalPower = powerSensors.reduce((a,e)=>a+Number(e.state),0);
  const offline = Object.values(states).filter(e=>CTRL_DOMAINS.has(e.entity_id.split('.')[0]) && !isNoise(e) && !available(e));
  return {ctrls, lights, onCount, avgTemp, powerSensors, totalPower, offline};
}
const DOMAIN_LABEL = {light:'灯光',switch:'开关',input_boolean:'开关',climate:'空调',fan:'风扇',media_player:'影音',cover:'窗帘',water_heater:'热水器',humidifier:'湿控',button:'按钮',number:'数值',select:'选项',remote:'遥控'};
function statMarkup(s){
  const drill = '<span class="drill">明细 ›</span>';
  return `<div class="stats">
    <div class="stat"><div class="label">${icon('plug')} 可控设备</div><div class="value" data-stat="devices">${s.ctrls.length}<small>个</small></div><div class="foot" data-stat="rooms">${Object.keys(groupedByRoom(s.ctrls)).length} 个房间已接入</div></div>
    <div class="stat clickable" data-act="stat" data-val="on"><div class="label">${icon('light')} 运行中${drill}</div><div class="value" data-stat="on">${s.onCount}<small>个</small></div><div class="foot" data-stat="lights">${s.lights.length} 盏灯亮着</div></div>
    <div class="stat clickable" data-act="stat" data-val="temp"><div class="label">${icon('thermo')} 平均温度${drill}</div><div class="value" data-stat="temp">${s.avgTemp}<small>°C</small></div><div class="foot">来自室内温湿度传感器</div></div>
    <div class="stat clickable" data-act="stat" data-val="power"><div class="label">${icon('power')} 实时功率${drill}</div><div class="value" data-stat="power">${s.totalPower.toFixed(1)}<small>W</small></div><div class="foot" data-stat="points">${s.powerSensors.length} 个功率监测点</div></div>
  </div>`;
}

/* ---------- stat detail drill-down ---------- */
let activeDetail = null;
function detailRow(name, sub, room, value, pct, cls){
  return `<div class="detail-row">
    <div class="detail-row-main"><span class="detail-name">${esc(name)}</span><span class="detail-val ${cls||''}">${esc(value)}</span></div>
    <div class="detail-row-sub"><span class="room-badge">${esc(room)}</span><span>${esc(sub)}</span></div>
    ${pct != null ? `<div class="detail-bar"><i style="width:${Math.max(2,Math.min(100,pct))}%"></i></div>` : ''}
  </div>`;
}
function groupTitle(name, count){ return `<div class="detail-group-title">${esc(name)} · ${count} 项</div>`; }
function renderDetail(type){
  const s = computeStats();
  const sum = (k,v) => `<div class="detail-sum"><div class="k">${k}</div><div class="v">${v}</div></div>`;

  if (type === 'on'){
    const list = s.ctrls.filter(e=>isOn(e));
    const groups = groupedByRoom(list);
    let html = `<div class="detail-summary">
      ${sum('运行中设备', list.length + ' 个')}${sum('亮灯', s.lights.length + ' 盏')}${sum('涉及房间', Object.keys(groups).length + ' 个')}</div>
      <div class="detail-note">统计范围：HA 中在线且可控的实体。空调按当前模式判断（关闭不计入），影音设备待机/播放中均计入，离线设备不计入。</div>`;
    for (const [room, items] of Object.entries(groups)){
      html += groupTitle(room, items.length);
      for (const e of items){
        const d = e.entity_id.split('.')[0];
        const state = d==='climate' ? modeText(e.state) : d==='media_player' ? stateText(e.state) : '开启';
        html += detailRow(cleanName(e), `${DOMAIN_LABEL[d]||d} · ${e.entity_id}`, room, state, null, 'warm');
      }
    }
    return {title:'运行中设备明细', html};
  }

  if (type === 'temp'){
    const list = Object.values(states).filter(e=>e.entity_id.includes('_temperature') && /^\d/.test(e.state) && (e.attributes.unit_of_measurement||'').includes('°'));
    list.sort((a,b)=>Number(b.state)-Number(a.state));
    let html = `<div class="detail-summary">
      ${sum('平均温度', s.avgTemp + ' °C')}${sum('传感器', list.length + ' 个')}${sum('最高 / 最低', (list.length?Number(list[0].state).toFixed(1):'--')+' / '+(list.length?Number(list[list.length-1].state).toFixed(1):'--')+' °C')}</div>
      <div class="detail-note">平均值 = 下列所有有效温度读数的算术平均。离线或读数异常的传感器不参与计算。</div>`;
    html += groupTitle('温度读数', list.length);
    for (const e of list){
      const v = Number(e.state);
      html += detailRow(cleanName(e), e.entity_id, roomOf(e), v.toFixed(1)+' °C', (v-15)/25*100, 'warm');
    }
    return {title:'平均温度明细', html};
  }

  if (type === 'power'){
    const list = [...s.powerSensors].sort((a,b)=>Number(b.state)-Number(a.state));
    const total = s.totalPower || 1;
    let html = `<div class="detail-summary">
      ${sum('实时总功率', s.totalPower.toFixed(1) + ' W')}${sum('监测点', list.length + ' 个')}${sum('最大单项', (list.length?Number(list[0].state).toFixed(1):'0.0')+' W')}</div>
      <div class="detail-note">合计为当前瞬时功率之和，不含累计用电量（kWh）。进度条表示各监测点占总功率的比例。</div>`;
    html += groupTitle('功率监测点', list.length);
    for (const e of list){
      const v = Number(e.state);
      html += detailRow(cleanName(e), e.entity_id, roomOf(e), v.toFixed(2)+' W', v/total*100, 'power');
    }
    return {title:'实时功率明细', html};
  }
  return {title:'详情', html:''};
}
function openStatDetail(type){
  activeDetail = type;
  const d = renderDetail(type);
  $('#detailTitle').textContent = d.title;
  $('#detailBody').innerHTML = d.html;
  $('#detailModal').classList.add('show');
}
function closeStatDetail(){ activeDetail = null; $('#detailModal').classList.remove('show'); }
function updateOverviewStats(){
  if (currentView !== 'overview') return;
  const s = computeStats();
  const put = (k,v,u) => { const el = $(`[data-stat="${k}"]`); if (el) el.innerHTML = `${v}<small>${u}</small>`; };
  const txt = (k,v) => { const el = $(`[data-stat="${k}"]`); if (el) el.textContent = v; };
  put('devices', s.ctrls.length, '个');
  put('on', s.onCount, '个');
  put('temp', s.avgTemp, '°C');
  put('power', s.totalPower.toFixed(1), 'W');
  txt('rooms', `${Object.keys(groupedByRoom(s.ctrls)).length} 个房间已接入`);
  txt('lights', `${s.lights.length} 盏灯亮着`);
  txt('points', `${s.powerSensors.length} 个功率监测点`);
}
function renderOverview(){
  const s = computeStats();
  const ctrls = s.ctrls;
  const offline = s.offline;
  let html = statMarkup(s);

  html += `<div class="section"><div class="section-head"><h2>${icon('grid')} 房间概览</h2><span class="hint">点击设备卡片即可控制</span></div>${roomFilterBar()}`;
  const groups = groupedByRoom(ctrls);
  for (const [room, list] of Object.entries(groups)){
    if (currentRoom !== 'all' && currentRoom !== room) continue;
    const show = list.filter(e => ['light','switch','climate','fan','media_player','water_heater','humidifier'].includes(e.entity_id.split('.')[0])).slice(0,6);
    if (!show.length) continue;
    html += `<div class="room-block"><div class="room-title">${esc(room)} <span class="badge">${list.length} 个设备</span></div><div class="grid">${show.map(renderCard).join('')}</div></div>`;
  }
  html += `</div>`;

  if (offline.length){
    html += `<div class="section"><div class="section-head"><h2>${icon('wifi')} 离线设备</h2><span class="hint">${offline.length} 个设备当前不可用</span></div>
      <div class="badge-row">${offline.slice(0,20).map(e=>`<span class="tag">${esc(cleanName(e))}</span>`).join('')}</div></div>`;
  }
  return html;
}
function renderDevices(){
  const ctrls = controlEntities();
  let html = `<div class="section"><div class="section-head"><h2>${icon('plug')} 全部设备</h2><span class="hint">共 ${ctrls.length} 个可控实体 · 实时同步</span></div>${roomFilterBar()}`;
  for (const [room, list] of Object.entries(groupedByRoom(ctrls))){
    if (currentRoom !== 'all' && currentRoom !== room) continue;
    html += `<div class="room-block"><div class="room-title">${esc(room)} <span class="badge">${list.length}</span></div><div class="grid">${list.map(renderCard).join('')}</div></div>`;
  }
  return html + `</div>`;
}
function renderEnviron(){
  const sensors = Object.values(states).filter(e => {
    const d = e.entity_id.split('.')[0];
    if (d !== 'sensor' && d !== 'binary_sensor') return false;
    if (isNoise(e)) return false;
    if (!dur(e)) return false;
    return /temperature|humidity|power|battery|illumination|contact|magnet|motion|pm25/i.test(e.entity_id);
  });
  const groups = groupedByRoom(sensors);
  let html = `<div class="section"><div class="section-head"><h2>${icon('sensor')} 环境感知</h2><span class="hint">${sensors.length} 个在线传感器 · 自动刷新</span></div>${roomFilterBar()}`;
  for (const [room, list] of Object.entries(groups)){
    if (currentRoom !== 'all' && currentRoom !== room) continue;
    html += `<div class="room-block"><div class="room-title">${esc(room)} <span class="badge">${list.length}</span></div><div class="env-grid">${list.map(e=>{
      const unit = e.attributes.unit_of_measurement || '';
      let val = /^\d/.test(e.state) ? e.state : stateZh(e.state);
      if (unit && /^\d/.test(val)) val = Number(val).toFixed(unit==='%'||unit==='lx'?0:1);
      const ik = /temp/i.test(e.entity_id)?'thermo':/humidity/i.test(e.entity_id)?'drop':/power/i.test(e.entity_id)?'power':/battery/i.test(e.entity_id)?'plug':'sensor';
      return `<div class="env-card" data-entity="${esc(e.entity_id)}" data-envcard="1"><div class="k">${icon(ik)} ${esc(cleanName(e))}</div><div class="v">${esc(val)}<small>${esc(unit)}</small></div><div class="sub">${esc(e.entity_id)}</div></div>`;
    }).join('')}</div></div>`;
  }
  return html + `</div>`;
}
const SCENES = [
  { id:'home', name:'回家模式', desc:'打开客厅与卧室灯光，空调调至舒适温度', ico:'home',
    acts:[['light','turn_on',{entity_id:'light.yeelink_lamp27_9c92_light'}],['light','turn_on',{entity_id:'light.philips_bulb_e789_light'}],['climate','set_temperature',{entity_id:'climate.lumi_mcn04_b386_air_conditioner',temperature:26}],['climate','set_hvac_mode',{entity_id:'climate.lumi_mcn04_b386_air_conditioner',hvac_mode:'cool'}]] },
  { id:'away', name:'离家模式', desc:'关闭所有灯光、插座与空调，安心出门', ico:'lock',
    acts:[['light','turn_off',{}],['switch','turn_off',{}],['climate','turn_off',{}]] },
  { id:'sleep', name:'睡眠模式', desc:'关闭灯光与电器，卧室空调调至 27°C', ico:'moon',
    acts:[['light','turn_off',{}],['switch','turn_off',{entity_id:'switch.cuco_cp5prd_d9ac_switch_2'}],['climate','set_temperature',{entity_id:'climate.lumi_v2_43ee_air_conditioner',temperature:27}],['climate','set_hvac_mode',{entity_id:'climate.lumi_v2_43ee_air_conditioner',hvac_mode:'cool'}]] },
  { id:'movie', name:'观影模式', desc:'调暗灯光，开启电视背景设备', ico:'tv',
    acts:[['light','turn_off',{entity_id:'light.philips_bulb_e789_light'}],['light','turn_on',{entity_id:'light.yeelink_lamp27_9c92_light',brightness_pct:25}],['switch','turn_on',{entity_id:'switch.cuco_cp5prd_d9ac_switch'}]] },
  { id:'wake', name:'起床模式', desc:'渐亮床头灯，开启新的一天', ico:'sun',
    acts:[['light','turn_on',{entity_id:'light.philips_bulb_e789_light',brightness_pct:80}],['climate','set_hvac_mode',{entity_id:'climate.lumi_mcn04_b386_air_conditioner',hvac_mode:'cool'}]] },
  { id:'offall', name:'一键全关', desc:'关闭全部可控设备', ico:'power',
    acts:[['light','turn_off',{}],['switch','turn_off',{}],['fan','turn_off',{}],['media_player','turn_off',{}],['climate','turn_off',{}]] },
];
function sceneCards(){
  return SCENES.map(s=>`<div class="scene-card" data-act="scene" data-val="${s.id}">
    <div class="ico">${icon(s.ico)}</div><h3>${s.name}</h3><p>${s.desc}</p></div>`).join('');
}
function renderScenes(){
  return `<div class="section"><div class="section-head"><h2>${icon('scene')} 智能场景</h2><span class="hint">组合多个设备，一键执行</span></div>
    <div class="scene-grid">${sceneCards()}</div></div>
    <div class="section"><div class="section-head"><h2>${icon('check')} 执行说明</h2></div>
    <div class="env-card"><div class="k">场景如何工作</div><div class="sub" style="font-size:12px;line-height:2;margin-top:8px">场景会按顺序向 Home Assistant 下发多个服务调用。<br>设备状态将通过实时通道同步更新到界面。<br>可在 <code>app.js</code> 的 SCENES 配置中自定义场景内容。</div></div></div>`;
}

function render(){
  const map = { overview:renderOverview, devices:renderDevices, environ:renderEnviron, scenes:renderScenes };
  content.innerHTML = (map[currentView] || renderOverview)();
}

/* ---------- interactions ---------- */
function domainOf(eid){ return eid.split('.')[0]; }
function refreshCard(eid){
  const e = states[eid]; if (!e) return;
  // 环境卡片：只更新数值，避免整页重绘引发布局抖动
  const env = $(`[data-entity="${CSS.escape(eid)}"][data-envcard]`);
  if (env){
    const v = $('.v', env);
    if (v){
      const unit = e.attributes.unit_of_measurement || '';
      let val = /^\d/.test(e.state) ? e.state : stateZh(e.state);
      if (unit && /^\d/.test(val)) val = Number(val).toFixed(unit==='%'||unit==='lx'?0:1);
      v.innerHTML = `${esc(val)}<small>${esc(unit)}</small>`;
    }
    return;
  }
  const old = $(`[data-entity="${CSS.escape(eid)}"].card`);
  // 实体不在当前视图时绝不整页 render，仅刷新总览统计数字
  if (!old) { updateOverviewStats(); return; }
  const active = document.activeElement;
  if (active && active.type === 'range' && old.contains(active) && dragging) return;
  // 卡片结构（按钮/滑块数量）变化时才替换，否则只更新文本与状态类，保持 DOM 稳定
  const tmp = document.createElement('div');
  tmp.innerHTML = renderCard(e);
  const fresh = tmp.firstElementChild;
  if (!fresh) return;
  const sameShape = old.children.length === fresh.children.length &&
    $$('button,input', old).map(x=>x.dataset.act).join('|') === $$('button,input', fresh).map(x=>x.dataset.act).join('|');
  if (sameShape){
    old.className = fresh.className;
    const oldTop = $('.card-icon', old), newTop = $('.card-icon', fresh);
    if (oldTop && newTop) oldTop.innerHTML = newTop.innerHTML;
    const oldFoot = $('.card-foot', old), newFoot = $('.card-foot', fresh);
    if (oldFoot && newFoot && oldFoot.innerHTML !== newFoot.innerHTML) oldFoot.innerHTML = newFoot.innerHTML;
    const oldMeta = $('.card-meta', old), newMeta = $('.card-meta', fresh);
    if (oldMeta && newMeta && oldMeta.textContent !== newMeta.textContent) oldMeta.textContent = newMeta.textContent;
    const oldChips = $('.chips', old), newChips = $('.chips', fresh);
    if (oldChips && newChips && oldChips.innerHTML !== newChips.innerHTML) oldChips.innerHTML = newChips.innerHTML;
    return;
  }
  old.replaceWith(fresh);
}
async function handleAction(el){
  const act = el.dataset.act, eid = el.dataset.entity, val = el.dataset.val;
  if (act === 'stat'){ openStatDetail(val); return; }
  if (act === 'room'){ currentRoom = val; render(); return; }
  if (act === 'scene'){
    const s = SCENES.find(x=>x.id===val); if (!s) return;
    let ok = true;
    for (const [d,svc,data] of s.acts){ if (!(await callService(d,svc,data))) { ok=false; break; } }
    if (ok) toast(`已执行「${s.name}」`);
    return;
  }
  if (!eid) return;
  const e = states[eid]; if (!e) return;
  const d = domainOf(eid);
  let ok = false;
  switch(act){
    case 'toggle': ok = await callService(d, isOn(e)?'turn_off':'turn_on', {entity_id:eid}); break;
    case 'press': ok = await callService(d, 'press', {entity_id:eid}); break;
    case 'temp-up': case 'temp-down': {
      const a = e.attributes;
      const key = d==='climate' ? 'temperature' : 'temperature';
      const cur = Number(a[key] ?? a.current_temperature ?? 22);
      const delta = act==='temp-up' ? 1 : -1;
      ok = await callService(d, 'set_temperature', {entity_id:eid, [key]:Math.round((cur+delta)*10)/10}); break;
    }
    case 'hvac': ok = await callService(d,'set_hvac_mode',{entity_id:eid,hvac_mode:val}); break;
    case 'fanmode': ok = await callService(d,'set_fan_mode',{entity_id:eid,fan_mode:val}); break;
    case 'playpause': ok = await callService(d,'media_play_pause',{entity_id:eid}); break;
    case 'cover-open': ok = await callService(d,'open_cover',{entity_id:eid}); break;
    case 'cover-close': ok = await callService(d,'close_cover',{entity_id:eid}); break;
    case 'cover-stop': ok = await callService(d,'stop_cover',{entity_id:eid}); break;
    case 'num-up': case 'num-down': {
      const cur = Number(e.state), st = Number(e.attributes.step||1), mn=Number(e.attributes.min??0), mx=Number(e.attributes.max??100);
      const nv = Math.min(mx,Math.max(mn,cur+(act==='num-up'?st:-st)));
      ok = await callService(d,'set_value',{entity_id:eid,value:nv}); break;
    }
    case 'select-opt': ok = await callService(d,'select_option',{entity_id:eid,option:val}); break;
    default: return;
  }
  if (ok) toast(`已控制：${cleanName(e)}`);
}
content.addEventListener('click', ev => {
  const el = ev.target.closest('[data-act]');
  if (el) handleAction(el);
});
content.addEventListener('pointerdown', ev => { if (ev.target.matches('input[type=range]')) dragging = true; });
window.addEventListener('pointerup', () => { dragging = false; });
content.addEventListener('input', async ev => {
  const el = ev.target;
  if (!el.matches('input[type=range]')) return;
  const eid = el.dataset.entity, act = el.dataset.act, v = Number(el.value), e = states[eid];
  if (!e) return;
  const d = domainOf(eid);
  if (act === 'brightness') await callService(d,'turn_on',{entity_id:eid,brightness_pct:v});
  else if (act === 'fanpct') await callService(d,'set_percentage',{entity_id:eid,percentage:v});
  else if (act === 'volume') await callService(d,'volume_set',{entity_id:eid,volume_level:v/100});
  else if (act === 'cover-pos') await callService(d,'set_cover_position',{entity_id:eid,position:v});
});

/* nav & header */
$$('.nav-item[data-view]').forEach(btn => btn.addEventListener('click', () => {
  $$('.nav-item[data-view]').forEach(b=>b.classList.remove('active'));
  btn.classList.add('active');
  currentView = btn.dataset.view; currentRoom = 'all'; render();
  $('#sidebar').classList.remove('open');
}));
$('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#refreshBtn').addEventListener('click', async () => {
  const btn = $('#refreshBtn'); btn.classList.add('spin');
  const r = await fetch('/api/states'); states = Object.fromEntries((await r.json()).map(e=>[e.entity_id,e]));
  render(); btn.classList.remove('spin'); toast('状态已刷新');
});
async function openSettings(){
  $('#settingsModal').classList.add('show');
  const body = $('#settingsBody');
  body.innerHTML = '<div class="empty" style="padding:20px">加载中…</div>';
  try{
    const [st, cfg] = await Promise.all([fetch('/api/settings'), fetch('/api/config')]);
    const setting = await st.json();
    haConfig = await cfg.json();
    const c = haConfig;
    // APK（standalone）模式：无需配置 HA 令牌，agent 自动发放；只配置连接地址
    let connHtml;
    if (STANDALONE){
      const modeBadge = setting.internal ? '内网直连' : '外网隧道';
      const tokenInfo = setting.has_token
        ? `已获取（${esc(setting.token_masked||'')}）`
        : `<span style="color:#f87171">未获取${setting.token_error?('：'+esc(setting.token_error)):''}</span>`;
      connHtml = `
      <div class="settings-section-title">连接方式（自动内外网切换）</div>
      <div class="kv"><span>当前模式</span><b>${modeBadge}</b></div>
      <div class="kv"><span>HA 令牌</span><b>${tokenInfo}</b></div>
      <label class="field-label" for="scInput">Agent Sharecode（外网门禁凭证）</label>
      <input id="scInput" class="field-input" type="text" value="${esc(setting.sharecode||'')}" autocomplete="off">
      <label class="field-label" for="extInput">外网隧道地址</label>
      <input id="extInput" class="field-input" type="text" value="${esc(setting.ext_url||'')}" autocomplete="off">
      <label class="field-label" for="intHaInput">内网 HA 直连地址</label>
      <input id="intHaInput" class="field-input" type="text" value="${esc(setting.int_ha_url||'')}" autocomplete="off">
      <label class="field-label" for="intAgentInput">内网 Agent 令牌服务地址</label>
      <input id="intAgentInput" class="field-input" type="text" value="${esc(setting.int_agent_url||'')}" autocomplete="off">
      <button class="save-btn" id="saveSettings">${icon('check')} 保存并重连</button>
      <div class="settings-note">HA 令牌由内网 agent 统一保管并发放（agent 1.0.5+），本机不存储令牌。</div>
      <div class="settings-divider"></div>
      <div class="settings-section-title">软件更新</div>
      <div class="kv"><span>当前版本</span><b>v${esc(setting.app_version||'—')}</b></div>
      <div class="kv" id="updLatestRow" style="display:none"><span>最新版本</span><b id="updLatest">—</b></div>
      <button class="save-btn" id="btnCheckUpdate">${icon('check')} 检查更新</button>
      <div class="settings-note" id="updNote">来源：GitHub Release · volcanochen/smart-home-hub</div>`;
    } else {
      connHtml = `
      <div class="settings-section-title">Home Assistant 连接</div>
      <label class="field-label" for="haUrl">服务地址</label>
      <input id="haUrl" class="field-input" type="text" value="${esc(setting.ha_url||'')}" placeholder="http://192.168.50.111:8123" autocomplete="off">
      <label class="field-label" for="haToken">长期令牌 ${setting.has_token?`<span class="token-hint">当前：${esc(setting.token_masked)}（留空则不修改）</span>`:''}</label>
      <input id="haToken" class="field-input" type="password" value="" placeholder="${setting.has_token?'留空保持原令牌':'粘贴长期访问令牌'}" autocomplete="new-password">
      <button class="save-btn" id="saveSettings">${icon('check')} 保存并连接</button>
      <div class="settings-note">控制指令经本地服务转发至 HA，令牌仅保存在本机配置文件中。</div>`;
    }
    body.innerHTML = connHtml + `
      <div class="settings-divider"></div>
      <div class="settings-section-title">系统信息</div>
      <div class="kv"><span>系统名称</span><b>${esc(c.location_name||'Home')}</b></div>
      <div class="kv"><span>HA 版本</span><b>${esc(c.version||'—')}</b></div>
      <div class="kv"><span>时区</span><b>${esc(c.time_zone||'—')}</b></div>
      <div class="kv"><span>区域</span><b>${registry.areas.length}</b></div>
      <div class="kv"><span>设备</span><b>${registry.devices.length}</b></div>
      <div class="kv"><span>实体</span><b>${Object.keys(states).length}</b></div>`;
    $('#saveSettings').addEventListener('click', async () => {
      const btn = $('#saveSettings');
      btn.disabled = true; btn.textContent = '连接中…';
      try{
        let r;
        if (STANDALONE){
          r = await fetch('/api/settings', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({
              ext_url: $('#extInput').value.trim(),
              sharecode: $('#scInput').value.trim(),
              int_ha_url: $('#intHaInput').value.trim(),
              int_agent_url: $('#intAgentInput').value.trim()
            })
          });
        } else {
          const url = $('#haUrl').value.trim();
          const token = $('#haToken').value.trim();
          r = await fetch('/api/settings', {
            method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({ha_url:url, token, keep_token:!token})
          });
        }
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || '保存失败');
        toast(STANDALONE ? `已连接（${d.internal ? '内网直连' : '外网隧道'}）` : `已连接：${$('#haUrl') ? $('#haUrl').value.trim() : ''}`);
        $('#settingsModal').classList.remove('show');
        location.reload();
      }catch(e){ toast('连接失败：' + e.message, true); btn.disabled = false; btn.textContent = '保存并重连'; }
    });
    // 检查更新（standalone）：同步桥调用，返回 JSON 字符串
    if (STANDALONE){
      const cb = $('#btnCheckUpdate');
      if (cb) cb.addEventListener('click', () => {
        cb.disabled = true; cb.textContent = '检查中…';
        let r;
        try{ r = JSON.parse(window.AndroidHub.checkUpdate()); }
        catch(e){ r = {ok:false, error:e.message}; }
        if (!r || !r.ok){
          toast('检查更新失败：' + ((r && r.error) || '网络不可用'), true);
          cb.disabled = false; cb.textContent = '检查更新';
          return;
        }
        $('#updLatestRow').style.display = '';
        $('#updLatest').textContent = 'v' + r.latest_version + (r.update_available ? ' · 有新版本' : ' · 已是最新');
        if (r.update_available){
          cb.disabled = false;
          cb.textContent = '下载并安装 v' + r.latest_version;
          cb.onclick = () => {
            cb.disabled = true;
            cb.textContent = '准备下载…';
            window.AndroidHub.installUpdate();
            toast('开始下载更新…');
          };
        } else {
          cb.disabled = false; cb.textContent = '检查更新';
          toast('当前已是最新版本 v' + r.latest_version);
        }
      });
    }
  }catch(e){ body.textContent = '加载失败：' + e.message; }
}
$('#btnSettings').addEventListener('click', openSettings);
// Android 壳内显示 HA 连接设置入口
if (window.AndroidHub){
  const appBtn = $('#btnAppSettings');
  if (appBtn){
    appBtn.style.display = 'flex';
    const label = appBtn.querySelector('span');
    if (label) label.textContent = STANDALONE ? 'HA 连接设置' : '中控服务地址';
    appBtn.addEventListener('click', () => window.AndroidHub.openSettings());
  }
}
$('#closeSettings').addEventListener('click', () => $('#settingsModal').classList.remove('show'));
$('#settingsModal').addEventListener('click', e => { if (e.target.id==='settingsModal') e.currentTarget.classList.remove('show'); });
$('#closeDetail').addEventListener('click', closeStatDetail);
$('#detailModal').addEventListener('click', e => { if (e.target.id==='detailModal') closeStatDetail(); });
document.addEventListener('keydown', e => { if (e.key==='Escape'){ closeStatDetail(); $('#settingsModal').classList.remove('show'); } });

/* clock & weather */
function updateClock(){
  const now = new Date();
  $('#clock').textContent = now.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
  const h = now.getHours();
  $('#greeting').textContent = h<6?'夜深了':h<11?'早上好':h<13?'中午好':h<18?'下午好':'晚上好';
  $('#dateText').textContent = now.toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'long'});
}
const WEATHER = {sunny:'晴',cloudy:'多云','partly-cloudy':'多云',rainy:'小雨',showery:'阵雨',thunderstorm:'雷阵雨',snowy:'雪',fog:'雾',clear:'晴朗'};
function updateWeather(){
  const w = states['weather.home']; if (!w) return;
  const t = w.attributes.temperature != null ? Number(w.attributes.temperature).toFixed(0)+'°' : '';
  const txt = (WEATHER[w.state]||w.state) + ' ' + t;
  $('#weatherChip').innerHTML = icon(/rain|shower/i.test(w.state)?'drop':'sun') + `<span>${esc(txt.trim())}</span>`;
}

/* 高频状态变化合并处理：120ms 内的事件批量刷新，减少 DOM 操作 */
let pendingIds = new Set();
let flushTimer = null;
function scheduleFlush(eid){
  pendingIds.add(eid);
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    const ids = [...pendingIds]; pendingIds.clear();
    for (const id of ids) refreshCard(id);
    // 明细弹窗打开时同步刷新其中的数值，不重建整页
    if (activeDetail && $('#detailModal').classList.contains('show')){
      const d = renderDetail(activeDetail);
      $('#detailBody').innerHTML = d.html;
    }
  }, 120);
}

/* 统一消息处理：Web 端走 /ws，APK 端由原生推送 */
function handleSocketMessage(m){
  if (m.type === 'snapshot'){
    states = Object.fromEntries(m.data.map(e=>[e.entity_id,e]));
    updateWeather(); render();
  } else if (m.type === 'reload'){
    Promise.all([fetch('/api/states'), fetch('/api/registry')]).then(async ([s,r])=>{
      states = Object.fromEntries((await s.json()).map(e=>[e.entity_id,e]));
      registry = await r.json(); buildLookups(); updateWeather(); render();
    });
  } else if (m.type === 'state_changed' && m.entity_id){
    states[m.entity_id] = m.data;
    if (m.entity_id === 'weather.home') updateWeather();
    scheduleFlush(m.entity_id);
  }
}
// 原生侧通过 evaluateJavascript 调用本函数推送 HA 事件
window.__haPush = function(json){
  let m; try{ m = JSON.parse(json); }catch{ return; }
  // APK 更新下载进度
  if (m.type === 'update_progress'){
    const cb = $('#btnCheckUpdate');
    if (cb && m.pct >= 0 && m.phase === 'download') cb.textContent = '下载中 ' + m.pct + '%…';
    if (cb && m.phase === 'confirm'){ cb.disabled = false; cb.textContent = '检查更新'; }
    if (cb && m.pct < 0){ cb.disabled = false; cb.textContent = '重试下载'; toast('更新失败：' + (m.error||''), true); }
    return;
  }
  handleSocketMessage(m);
};

/* websocket（Web 模式）；APK 模式由原生 HA 桥实时推送 */
function connectWS(){
  if (STANDALONE){
    const ok = window.AndroidHub.haReady && window.AndroidHub.haReady();
    $('#haStatus').classList.toggle('online', !!ok);
    $('#haStatus').lastElementChild.textContent = ok ? '实时连接正常' : '未配置 HA，点击设置';
    return;
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => { $('#haStatus').classList.add('online'); $('#haStatus').lastElementChild.textContent = '实时连接正常'; };
  ws.onclose = () => { $('#haStatus').classList.remove('online'); $('#haStatus').lastElementChild.textContent = '连接断开，重试中…'; setTimeout(connectWS, 3000); };
  ws.onerror = () => {};
  ws.onmessage = ev => {
    let m; try{ m = JSON.parse(ev.data); }catch{ return; }
    handleSocketMessage(m);
  };
}

async function init(){
  try{
    const [s, r] = await Promise.all([fetch('/api/states'), fetch('/api/registry')]);
    states = Object.fromEntries((await s.json()).map(e=>[e.entity_id,e]));
    registry = await r.json();
    buildLookups();
    updateWeather(); render();
  }catch(e){ content.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; }
  updateClock(); setInterval(updateClock, 1000);
  // 支持 ?view=devices|environ|scenes 直达
  const qv = new URLSearchParams(location.search).get('view');
  if (qv && ['overview','devices','environ','scenes'].includes(qv)){
    currentView = qv;
    const nav = $(`.nav-item[data-view="${qv}"]`);
    if (nav){ $$('.nav-item[data-view]').forEach(b=>b.classList.remove('active')); nav.classList.add('active'); }
    render();
  }
  connectWS();
}
init();
