import type { ProjectBlueprint, VirtualFiles } from '../src/types.ts';

const SEED_PROJECT_1_ID = 'proj_amber_roastery';
const SEED_PROJECT_2_ID = 'proj_sprint_pulse';

const cafeV1Files: VirtualFiles = {
  'index.html': `<div class="cafe-shell">
  <header class="hero">
    <div class="brand-row">
      <span class="badge">AMBER ROASTERY · 琥珀手冲研究所</span>
      <span class="hours">营业中 · 08:30 - 20:30</span>
    </div>
    <h1>慢烘单一产地豆，现磨手冲直达吧台</h1>
    <p>选择豆单、烘焙度与冷热出品，订单实时同步至云端吧台队列。</p>
  </header>
  <main class="grid">
    <section id="menu-list" class="menu-grid"></section>
  </main>
</div>`,
  'styles.css': `:root {
  --bg: #FAF6F0;
  --card: #FFFFFF;
  --ink: #1F1A17;
  --muted: #786B62;
  --accent: #C86D25;
  --border: #E8DFD3;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font-family: "PingFang SC", system-ui, sans-serif; }
.cafe-shell { max-width: 960px; margin: 0 auto; padding: 32px 20px; }
.badge { background: #EFE4D6; color: var(--accent); padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
.brand-row { display: flex; justify-content: space-between; align-items: center; }
.hours { font-size: 13px; color: var(--muted); }
.hero h1 { margin: 14px 0 8px; font-size: 28px; }
.hero p { margin: 0 0 24px; color: var(--muted); }
.menu-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px; }
.bean-card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px; }
.bean-card h3 { margin: 0 0 6px; }
.price { color: var(--accent); font-weight: 700; font-size: 18px; }`,
  'app.js': `const BEANS = [
  { id: 'gesha', name: '巴拿马 翡翠庄园红标瑰夏', notes: '茉莉花 · 佛手柑 · 蜂蜜', price: 58 },
  { id: 'yirga', name: '埃塞俄比亚 耶加雪菲果丁丁', notes: '白桃 · 柠檬茶 · 蔗糖', price: 38 },
  { id: 'kenya', name: '肯尼亚 涅里 AA 水洗', notes: '黑醋栗 · 圣女果 · 乌梅', price: 42 }
];
const root = document.getElementById('menu-list');
if (root) {
  root.innerHTML = BEANS.map(b => \`
    <article class="bean-card">
      <h3>\${b.name}</h3>
      <p style="color:#786B62;font-size:13px;">\${b.notes}</p>
      <div class="price">¥\${b.price}</div>
    </article>
  \`).join('');
}`,
};

const cafeV2Files: VirtualFiles = {
  'index.html': `<div class="cafe-app">
  <header class="topbar">
    <div>
      <span class="eyebrow">AMBER ROASTERY · SPECIALTY POUR-OVER</span>
      <h1 class="hero-title">琥珀手冲咖啡馆 · 在线点单与实时出杯看板</h1>
    </div>
    <div class="stats-pill" id="live-stats">云端队列同步中...</div>
  </header>

  <div class="workspace-cols">
    <section class="menu-section">
      <div class="section-head">
        <h2>今日单品豆单</h2>
        <div class="filter-tabs" id="roast-filters">
          <button class="chip active" data-filter="all">全部风味</button>
          <button class="chip" data-filter="浅烘花果">浅烘花果</button>
          <button class="chip" data-filter="中烘醇厚">中烘醇厚</button>
        </div>
      </div>
      <div class="menu-cards" id="menu-cards"></div>
    </section>

    <aside class="queue-panel">
      <div class="order-box">
        <h3>定制你的手冲参数</h3>
        <form id="order-form">
          <label>取餐称呼
            <input type="text" id="guest-name" placeholder="例如：Lumix / 靠窗3号桌" required />
          </label>
          <label>精选咖啡豆
            <select id="bean-select"></select>
          </label>
          <div class="row-2">
            <label>出品温度
              <select id="brew-temp">
                <option value="92°C 热手冲">92°C 热手冲</option>
                <option value="日式急冷冰手冲">日式急冷冰手冲</option>
              </select>
            </label>
            <label>甜感/风味偏好
              <select id="brew-note">
                <option value="突出花香酸质">突出花香酸质</option>
                <option value="均衡醇厚甜感">均衡醇厚甜感</option>
              </select>
            </label>
          </div>
          <button type="submit" class="submit-btn" id="place-order-btn">提交至吧台云端队列</button>
        </form>
      </div>

      <div class="board-box">
        <div class="board-head">
          <h3>吧台实时出杯队列 (AtomsCloud)</h3>
          <span class="pulse-dot"></span>
        </div>
        <div id="order-queue" class="queue-list"></div>
      </div>
    </aside>
  </div>
</div>`,
  'styles.css': `:root {
  --bg: #F7F3EC;
  --surface: #FFFDF9;
  --surface-2: #F0E8DC;
  --ink: #1D1814;
  --muted: #76685C;
  --amber: #C4621D;
  --amber-dark: #9D4B11;
  --olive: #2D6A4F;
  --line: #E4D9C8;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: radial-gradient(circle at top right, #EFE4D2 0%, var(--bg) 52%);
  color: var(--ink);
  font-family: "PingFang SC", "Hiragino Sans GB", system-ui, sans-serif;
  line-height: 1.5;
}
.cafe-app { max-width: 1120px; margin: 0 auto; padding: 28px 22px 44px; }
.topbar {
  display: flex; justify-content: space-between; align-items: flex-end;
  gap: 16px; padding-bottom: 20px; border-bottom: 1px solid var(--line); margin-bottom: 24px;
}
.eyebrow { font-size: 11px; letter-spacing: 0.14em; font-weight: 700; color: var(--amber); }
.hero-title { margin: 6px 0 0; font-size: 26px; font-weight: 800; letter-spacing: -0.02em; }
.stats-pill {
  background: var(--ink); color: #FFF9F2; padding: 8px 14px; border-radius: 999px;
  font-size: 12px; font-weight: 600; white-space: nowrap;
}
.workspace-cols { display: grid; grid-template-columns: 1.25fr 0.95fr; gap: 24px; align-items: start; }
@media (max-width: 860px) {
  .workspace-cols { grid-template-columns: 1fr; }
  .topbar { flex-direction: column; align-items: flex-start; }
}
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; flex-wrap: wrap; gap: 10px; }
.section-head h2 { margin: 0; font-size: 18px; }
.filter-tabs { display: flex; gap: 6px; }
.chip {
  border: 1px solid var(--line); background: var(--surface); color: var(--muted);
  padding: 5px 12px; border-radius: 999px; font-size: 12px; cursor: pointer; transition: all 0.15s;
}
.chip.active, .chip:hover { background: var(--amber); color: #fff; border-color: var(--amber); }
.menu-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 14px; }
.bean-card {
  background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 16px;
  display: flex; flex-direction: column; justify-content: space-between;
  transition: transform 0.16s ease, box-shadow 0.16s ease;
}
.bean-card:hover { transform: translateY(-2px); box-shadow: 0 10px 24px rgba(29,24,20,0.07); }
.roast-tag {
  display: inline-block; font-size: 11px; font-weight: 600; padding: 2px 8px;
  border-radius: 4px; background: var(--surface-2); color: var(--amber-dark); margin-bottom: 8px;
}
.bean-title { margin: 0 0 6px; font-size: 16px; font-weight: 700; }
.bean-notes { margin: 0 0 14px; font-size: 13px; color: var(--muted); }
.card-foot { display: flex; justify-content: space-between; align-items: center; border-top: 1px dashed var(--line); padding-top: 10px; }
.bean-price { font-size: 18px; font-weight: 800; color: var(--amber); }
.pick-btn {
  background: var(--ink); color: #fff; border: 0; border-radius: 8px;
  padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
}
.pick-btn:hover { background: var(--amber); }
.order-box, .board-box {
  background: var(--surface); border: 1px solid var(--line); border-radius: 16px; padding: 18px;
}
.board-box { margin-top: 16px; }
.order-box h3, .board-box h3 { margin: 0 0 12px; font-size: 16px; }
form label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 10px; }
form input, form select {
  width: 100%; margin-top: 4px; padding: 9px 11px; border-radius: 8px;
  border: 1px solid var(--line); background: #fff; color: var(--ink); font-size: 13px;
}
.row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.submit-btn {
  width: 100%; margin-top: 6px; padding: 11px; border: 0; border-radius: 10px;
  background: var(--amber); color: #fff; font-weight: 700; font-size: 14px; cursor: pointer;
  transition: background 0.15s;
}
.submit-btn:hover { background: var(--amber-dark); }
.board-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
.board-head h3 { margin: 0; }
.pulse-dot { width: 9px; height: 9px; border-radius: 50%; background: var(--olive); box-shadow: 0 0 0 4px rgba(45,106,79,0.18); }
.queue-list { display: flex; flex-direction: column; gap: 10px; max-height: 320px; overflow-y: auto; }
.ticket {
  border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; background: #FFFBF5;
  display: flex; justify-content: space-between; align-items: center; gap: 10px;
}
.ticket.done { opacity: 0.68; background: #F3F5F2; }
.ticket-title { font-weight: 700; font-size: 13px; }
.ticket-sub { font-size: 12px; color: var(--muted); }
.ticket-actions { display: flex; gap: 6px; align-items: center; }
.status-btn {
  border: 1px solid var(--line); background: #fff; border-radius: 6px;
  padding: 4px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
}
.status-btn.brewing { border-color: var(--amber); color: var(--amber); }
.status-btn.ready { background: var(--olive); color: #fff; border-color: var(--olive); }`,
  'app.js': `const BEANS = [
  { id: 'gesha', name: '巴拿马 翡翠庄园红标瑰夏', roast: '浅烘花果', notes: '茉莉花 · 佛手柑 · 柑橘蜜茶', price: 58 },
  { id: 'yirga', name: '埃塞 耶加雪菲果丁丁水洗', roast: '浅烘花果', notes: '白桃 · 柠檬红茶 · 清甜蔗糖', price: 38 },
  { id: 'colombia', name: '哥伦比亚 粉红波旁厌氧日晒', roast: '浅烘花果', notes: '草莓果酱 · 热带百香果 · 酒香', price: 46 },
  { id: 'mandheling', name: '印尼 黄金曼特宁林东陈年', roast: '中烘醇厚', notes: '黑巧 · 雪松木质 · 焦糖回甘', price: 40 }
];

let currentFilter = 'all';
let orders = [];

const menuEl = document.getElementById('menu-cards');
const selectEl = document.getElementById('bean-select');
const queueEl = document.getElementById('order-queue');
const statsEl = document.getElementById('live-stats');
const formEl = document.getElementById('order-form');

function renderMenu() {
  const list = currentFilter === 'all' ? BEANS : BEANS.filter(b => b.roast === currentFilter);
  menuEl.innerHTML = list.map(b => \`
    <article class="bean-card">
      <div>
        <span class="roast-tag">\${b.roast}</span>
        <h3 class="bean-title">\${b.name}</h3>
        <p class="bean-notes">\${b.notes}</p>
      </div>
      <div class="card-foot">
        <span class="bean-price">¥\${b.price}</span>
        <button class="pick-btn" data-pick="\${b.id}">选这支豆</button>
      </div>
    </article>
  \`).join('');
}

function populateSelect() {
  selectEl.innerHTML = BEANS.map(b => \`<option value="\${b.id}">\${b.name} (¥\${b.price})</option>\`).join('');
}

function renderQueue() {
  const brewingCount = orders.filter(o => o.status !== '已出杯').length;
  statsEl.textContent = \`待制作 \${brewingCount} 杯 · 累计订单 \${orders.length} 单\`;
  if (orders.length === 0) {
    queueEl.innerHTML = '<p style="color:#76685C;font-size:13px;">暂无排队订单，快来点第一杯手冲吧！</p>';
    return;
  }
  queueEl.innerHTML = orders.map(o => \`
    <div class="ticket \${o.status === '已出杯' ? 'done' : ''}">
      <div>
        <div class="ticket-title">\${o.guest} · \${o.beanName}</div>
        <div class="ticket-sub">\${o.temp} · \${o.note} · ¥\${o.price}</div>
      </div>
      <div class="ticket-actions">
        <button class="status-btn \${o.status === '已出杯' ? 'ready' : 'brewing'}" data-toggle="\${o.id}">
          \${o.status === '已出杯' ? '✓ 已出杯' : '冲煮中 → 点此出杯'}
        </button>
        <button class="status-btn" data-del="\${o.id}" title="移除">×</button>
      </div>
    </div>
  \`).join('');
}

async function loadOrders() {
  const list = await window.AtomsCloud.list('orders');
  if (!list || list.length === 0) {
    const seeds = [
      { id: 'ord_101', guest: '靠窗2号桌 · 陈小姐', beanName: '巴拿马 翡翠庄园红标瑰夏', temp: '92°C 热手冲', note: '突出花香酸质', price: 58, status: '手冲闷蒸中', createdAt: Date.now() - 180000 },
      { id: 'ord_102', guest: '外带自提 · 阿哲', beanName: '埃塞 耶加雪菲果丁丁水洗', temp: '日式急冷冰手冲', note: '均衡醇厚甜感', price: 38, status: '已出杯', createdAt: Date.now() - 420000 }
    ];
    for (const s of seeds) {
      await window.AtomsCloud.set('orders', s.id, s);
    }
    orders = seeds;
  } else {
    orders = list.map(item => item.value).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }
  renderQueue();
}

document.getElementById('roast-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  currentFilter = btn.dataset.filter;
  document.querySelectorAll('#roast-filters .chip').forEach(c => c.classList.toggle('active', c === btn));
  renderMenu();
});

menuEl.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick]');
  if (!btn) return;
  selectEl.value = btn.dataset.pick;
  document.getElementById('guest-name').focus();
});

formEl.addEventListener('submit', async (e) => {
  e.preventDefault();
  const guest = document.getElementById('guest-name').value.trim();
  const bean = BEANS.find(b => b.id === selectEl.value) || BEANS[0];
  const temp = document.getElementById('brew-temp').value;
  const note = document.getElementById('brew-note').value;
  if (!guest) return;

  const activeConns = (window.AtomsConnectors && window.AtomsConnectors.active) || [];
  if (activeConns.includes('stripe') && window.AtomsStripe) {
    const payRes = await window.AtomsStripe.checkout({ name: bean.name + ' (' + temp + ')', amount: bean.price });
    if (!payRes || !payRes.paid) return;
  }

  const newOrder = {
    id: 'ord_' + Date.now(),
    guest,
    beanName: bean.name,
    temp,
    note,
    price: bean.price,
    status: '手冲闷蒸中',
    createdAt: Date.now()
  };
  orders.unshift(newOrder);
  renderQueue();
  formEl.reset();
  selectEl.value = bean.id;
  await window.AtomsCloud.set('orders', newOrder.id, newOrder);

  if (activeConns.includes('google_ads') && window.AtomsAds) {
    window.AtomsAds.trackConversion('coffee_order_paid', bean.price);
  }
  if (activeConns.includes('ga4') && window.AtomsAnalytics) {
    window.AtomsAnalytics.track('purchase', { item: bean.name, value: bean.price });
  }
  if (activeConns.includes('webhook') && window.AtomsWebhook) {
    window.AtomsWebhook.notify('☕ 新手冲订单：' + guest + ' 下单了「' + bean.name + '」(' + temp + ') ¥' + bean.price, newOrder);
  }
});

queueEl.addEventListener('click', async (e) => {
  const toggleBtn = e.target.closest('[data-toggle]');
  if (toggleBtn) {
    const target = orders.find(o => o.id === toggleBtn.dataset.toggle);
    if (target) {
      target.status = target.status === '已出杯' ? '手冲闷蒸中' : '已出杯';
      renderQueue();
      await window.AtomsCloud.set('orders', target.id, target);
    }
    return;
  }
  const delBtn = e.target.closest('[data-del]');
  if (delBtn) {
    const id = delBtn.dataset.del;
    orders = orders.filter(o => o.id !== id);
    renderQueue();
    await window.AtomsCloud.remove('orders', id);
  }
});

populateSelect();
renderMenu();
loadOrders();`,
};

const cafeBlueprint: ProjectBlueprint = {
  productGoal: '为独立精品手冲咖啡馆提供免登录在线选豆点单与吧台实时出杯队列系统',
  targetAudience: '到店扫码顾客与吧台咖啡师',
  coreFeatures: [
    '按烘焙风味（浅烘花果 / 中烘醇厚）筛选精品豆单',
    '一键选豆联动冲煮温度与甜感偏好定制表单',
    '基于 AtomsCloud (Cloudflare D1) 的实时出杯队列与状态流转',
    '桌面双栏与手机端单栏自适应排版',
  ],
  interactionNotes: [
    '点击任意豆卡「选这支豆」自动选中右侧下拉菜单并聚焦顾客称呼输入框',
    '点击队列卡片可一键切换「手冲闷蒸中 ↔ 已出杯」，刷新浏览器状态永久保留',
  ],
  cloudCollections: [
    {
      name: 'orders',
      purpose: '保存顾客手冲订单及咖啡师出杯状态',
      sampleFields: ['id', 'guest', 'beanName', 'temp', 'note', 'price', 'status'],
    },
  ],
  filePlan: [
    { path: 'index.html', responsibility: '顶部状态栏、左栏精品豆单筛选与右栏点单+出杯看板' },
    { path: 'styles.css', responsibility: '暖米纸感编辑部配色（#F7F3EC + 烘焙琥珀 #C4621D）' },
    { path: 'app.js', responsibility: '风味筛选、订单提交与 window.AtomsCloud 异步双向同步' },
  ],
  designDirection: 'Warm Roastery Editorial · 暖米手工纸底色搭配深烘焙咖啡墨色与焦糖琥珀高光',
};

const sprintFiles: VirtualFiles = {
  'index.html': `<div class="board-shell">
  <header class="board-header">
    <div>
      <span class="tag">SPRINT PULSE · AI NATIVE TEAM TRACKER</span>
      <h1>研发冲刺看板 · WIP 约束与进度追踪</h1>
    </div>
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
      <div class="metrics" id="sprint-metrics"></div>
      <button type="button" id="feishu-sync-btn" style="background:#00D6B9;color:#0E1116;border:0;border-radius:8px;padding:7px 12px;font-size:12px;font-weight:700;cursor:pointer;">🔔 推送冲刺进度到飞书</button>
    </div>
  </header>

  <form class="quick-add" id="task-form">
    <input type="text" id="task-title" placeholder="输入新研发任务（例如：接入多模型故障转移网关）..." required />
    <select id="task-owner">
      <option value="Alex · FE">Alex · 全栈</option>
      <option value="Bob · Arch">Bob · 架构</option>
      <option value="Emma · PM">Emma · 产品</option>
    </select>
    <select id="task-priority">
      <option value="P0">P0 紧急</option>
      <option value="P1" selected>P1 核心</option>
      <option value="P2">P2 优化</option>
    </select>
    <button type="submit">+ 新建任务卡</button>
  </form>

  <main class="columns" id="kanban-cols"></main>
</div>`,
  'styles.css': `:root {
  --bg: #0E1116;
  --panel: #161B22;
  --card: #1E2530;
  --line: #2B3442;
  --text: #EEF2F6;
  --muted: #8B97A8;
  --amber: #F59E0B;
  --emerald: #10B981;
  --rose: #F43F5E;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, sans-serif; }
.board-shell { max-width: 1160px; margin: 0 auto; padding: 26px 20px 40px; }
.board-header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 20px; flex-wrap: wrap; }
.tag { font-size: 11px; letter-spacing: 0.12em; color: var(--amber); font-weight: 700; }
.board-header h1 { margin: 6px 0 0; font-size: 24px; }
.metrics { display: flex; gap: 10px; font-size: 12px; }
.metric-pill { background: var(--panel); border: 1px solid var(--line); padding: 6px 12px; border-radius: 8px; }
.quick-add {
  display: grid; grid-template-columns: 1fr 140px 120px 130px; gap: 10px;
  background: var(--panel); border: 1px solid var(--line); padding: 12px; border-radius: 12px; margin-bottom: 20px;
}
@media (max-width: 780px) { .quick-add { grid-template-columns: 1fr; } }
.quick-add input, .quick-add select {
  background: var(--bg); border: 1px solid var(--line); color: var(--text); padding: 9px 12px; border-radius: 8px; font-size: 13px;
}
.quick-add button {
  background: var(--amber); color: #0E1116; border: 0; border-radius: 8px; font-weight: 700; cursor: pointer;
}
.columns { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
@media (max-width: 860px) { .columns { grid-template-columns: 1fr; } }
.col { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 14px; min-height: 340px; }
.col-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-size: 13px; font-weight: 700; }
.count { background: var(--card); padding: 2px 8px; border-radius: 999px; font-size: 11px; color: var(--muted); }
.task-card {
  background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin-bottom: 10px;
}
.task-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; font-size: 11px; }
.prio { padding: 2px 6px; border-radius: 4px; font-weight: 700; }
.prio.P0 { background: rgba(244,63,94,0.18); color: var(--rose); }
.prio.P1 { background: rgba(245,158,11,0.18); color: var(--amber); }
.prio.P2 { background: rgba(16,185,129,0.18); color: var(--emerald); }
.task-title { font-size: 14px; font-weight: 600; margin-bottom: 10px; line-height: 1.4; }
.task-actions { display: flex; justify-content: space-between; align-items: center; }
.move-btn {
  background: var(--bg); color: var(--text); border: 1px solid var(--line);
  border-radius: 6px; padding: 4px 9px; font-size: 11px; cursor: pointer;
}
.move-btn:hover { border-color: var(--amber); color: var(--amber); }`,
  'app.js': `const COLS = [
  { id: 'todo', label: '待开发 · Backlog' },
  { id: 'doing', label: '进行中 · In Progress' },
  { id: 'done', label: '已交付 · Shipped' }
];

let tasks = [];
const colsEl = document.getElementById('kanban-cols');
const metricsEl = document.getElementById('sprint-metrics');

function render() {
  const doneCount = tasks.filter(t => t.col === 'done').length;
  const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;
  metricsEl.innerHTML = \`
    <span class="metric-pill">总任务 <strong>\${tasks.length}</strong></span>
    <span class="metric-pill">冲刺完成率 <strong style="color:#10B981">\${pct}%</strong></span>
  \`;
  colsEl.innerHTML = COLS.map(col => {
    const items = tasks.filter(t => t.col === col.id);
    return \`
      <section class="col">
        <div class="col-head"><span>\${col.label}</span><span class="count">\${items.length}</span></div>
        \${items.map(t => \`
          <article class="task-card">
            <div class="task-top">
              <span class="prio \${t.priority}">\${t.priority}</span>
              <span style="color:#8B97A8">\${t.owner}</span>
            </div>
            <div class="task-title">\${t.title}</div>
            <div class="task-actions">
              <div style="display:flex;gap:6px;">
                \${col.id !== 'todo' ? \`<button class="move-btn" data-move="\${t.id}" data-dir="-1">← 回退</button>\` : ''}
                \${col.id !== 'done' ? \`<button class="move-btn" data-move="\${t.id}" data-dir="1">推进 →</button>\` : ''}
              </div>
              <button class="move-btn" data-del="\${t.id}">删除</button>
            </div>
          </article>
        \`).join('')}
      </section>
    \`;
  }).join('');
}

async function init() {
  const list = await window.AtomsCloud.list('tasks');
  if (!list || list.length === 0) {
    const seeds = [
      { id: 'tsk_1', title: '实现 Mike → Emma → Bob → Alex 多智能体 SSE 协同流', owner: 'Alex · FE', priority: 'P0', col: 'done' },
      { id: 'tsk_2', title: '注入沙盒 Visual Inspect 点选元素局部编辑桥接器', owner: 'Bob · Arch', priority: 'P1', col: 'doing' },
      { id: 'tsk_3', title: '打通 AtomsCloud (Cloudflare D1) 子应用云端持久化', owner: 'Alex · FE', priority: 'P0', col: 'done' },
      { id: 'tsk_4', title: '支持一键独立 URL 发布与多版本快照回退', owner: 'Emma · PM', priority: 'P1', col: 'todo' }
    ];
    for (const s of seeds) await window.AtomsCloud.set('tasks', s.id, s);
    tasks = seeds;
  } else {
    tasks = list.map(i => i.value);
  }
  render();
}

document.getElementById('task-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('task-title');
  const title = input.value.trim();
  if (!title) return;
  const item = {
    id: 'tsk_' + Date.now(),
    title,
    owner: document.getElementById('task-owner').value,
    priority: document.getElementById('task-priority').value,
    col: 'todo'
  };
  tasks.unshift(item);
  input.value = '';
  render();
  await window.AtomsCloud.set('tasks', item.id, item);
  if (window.AtomsWebhook) {
    window.AtomsWebhook.notify('📋 新建冲刺任务 [' + item.priority + '] ' + item.title + '（负责人：' + item.owner + '）', item);
  }
});

const feishuSyncBtn = document.getElementById('feishu-sync-btn');
if (feishuSyncBtn) {
  feishuSyncBtn.addEventListener('click', async () => {
    const doneCount = tasks.filter(t => t.col === 'done').length;
    const doingCount = tasks.filter(t => t.col === 'doing').length;
    const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;
    if (window.AtomsWebhook) {
      await window.AtomsWebhook.notify(
        '📊 **SprintPulse 冲刺日报**\n- 总任务数：' + tasks.length + ' 项（进行中 ' + doingCount + ' / 已交付 ' + doneCount + '）\n- 当前冲刺完成率：**' + pct + '%**',
        { total: tasks.length, doingCount, doneCount, completionPct: pct }
      );
    }
  });
}

colsEl.addEventListener('click', async (e) => {
  const moveBtn = e.target.closest('[data-move]');
  if (moveBtn) {
    const t = tasks.find(x => x.id === moveBtn.dataset.move);
    if (!t) return;
    const idx = COLS.findIndex(c => c.id === t.col);
    const next = COLS[idx + Number(moveBtn.dataset.dir)];
    if (next) {
      t.col = next.id;
      render();
      await window.AtomsCloud.set('tasks', t.id, t);
      if (next.id === 'done' && window.AtomsWebhook) {
        const doneCount = tasks.filter(x => x.col === 'done').length;
        const pct = tasks.length ? Math.round((doneCount / tasks.length) * 100) : 0;
        window.AtomsWebhook.notify('🎉 任务已交付上线：[' + t.priority + '] ' + t.title + '（完成率升至 ' + pct + '%）', t);
      }
    }
    return;
  }
  const delBtn = e.target.closest('[data-del]');
  if (delBtn) {
    const id = delBtn.dataset.del;
    tasks = tasks.filter(x => x.id !== id);
    render();
    await window.AtomsCloud.remove('tasks', id);
  }
});

init();`,
};

const sprintBlueprint: ProjectBlueprint = {
  productGoal: '为敏捷小团队提供免登录即开即用的冲刺任务看板与完成率实时统计',
  targetAudience: 'AI Native 研发小组与独立开发者',
  coreFeatures: ['三栏状态流转看板', 'P0/P1/P2 优先级标识', '冲刺完成率实时指标', 'AtomsCloud D1 实时持久化'],
  interactionNotes: ['一键推进或回退任务卡片并自动同步云端数据库'],
  cloudCollections: [{ name: 'tasks', purpose: '冲刺看板任务卡持久化', sampleFields: ['id', 'title', 'owner', 'priority', 'col'] }],
  filePlan: [
    { path: 'index.html', responsibility: '看板头部指标、快捷建卡栏与三列容器' },
    { path: 'styles.css', responsibility: '深色工程控制台视觉主题' },
    { path: 'app.js', responsibility: '状态流转与 AtomsCloud 读写同步' },
  ],
  designDirection: 'Dark Graphite Engineering Console · 高对比状态徽章与紧凑栅格',
};

export async function ensureSeeded(db: D1Database): Promise<void> {
  const existing = await db
    .prepare('SELECT id FROM projects WHERE id = ? LIMIT 1')
    .bind(SEED_PROJECT_1_ID)
    .first<{ id: string }>();

  if (existing) {
    await db.batch([
      db
        .prepare('UPDATE versions SET files_json = ? WHERE id = ?')
        .bind(JSON.stringify(cafeV2Files), 'ver_amber_v2'),
      db
        .prepare('UPDATE versions SET files_json = ? WHERE id = ?')
        .bind(JSON.stringify(sprintFiles), 'ver_sprint_v1'),
    ]);
    return;
  }

  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 600_000).toISOString();

  const v1Id = 'ver_amber_v1';
  const v2Id = 'ver_amber_v2';
  const sprintV1Id = 'ver_sprint_v1';

  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO projects
        (id, workspace_id, title, tagline, status, active_version_id, published_slug, published_version_id, model_id, is_featured, created_at, updated_at)
        VALUES (?, 'public', ?, ?, 'ready', ?, 'amber-roastery', ?, '@cf/qwen/qwen2.5-coder-32b-instruct', 1, ?, ?)`
      )
      .bind(
        SEED_PROJECT_1_ID,
        '琥珀手冲咖啡馆 · 点单与吧台看板',
        '单品豆风味筛选 + 在线冲煮定制 + AtomsCloud 实时出杯队列',
        v2Id,
        v2Id,
        earlier,
        now
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`
      )
      .bind(
        v1Id,
        SEED_PROJECT_1_ID,
        'Version 1 · 精品咖啡豆单首屏原型',
        '完成琥珀手冲咖啡馆首屏视觉与三大单一产地豆单展示。',
        JSON.stringify(cafeBlueprint),
        JSON.stringify(cafeV1Files),
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, created_at)
         VALUES (?, ?, 2, ?, ?, ?, ?, ?)`
      )
      .bind(
        v2Id,
        SEED_PROJECT_1_ID,
        'Version 2 · 接入冲煮参数定制与 AtomsCloud 吧台队列',
        '新增浅烘/中烘风味筛选、冲煮温度与甜感定制表单，并打通 AtomsCloud (D1) 实时出杯状态流转。',
        JSON.stringify(cafeBlueprint),
        JSON.stringify(cafeV2Files),
        now
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 1, 'user', NULL, ?, '{}', ?)`
      )
      .bind(
        'msg_amber_1',
        SEED_PROJECT_1_ID,
        '帮我做一个独立精品手冲咖啡馆网站：左边可以按烘焙度筛选豆单，右边能定制冲煮温度下单，还要有一个基于云端持久化的吧台实时出杯队列，用温暖高级的纸感配色。',
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 2, 'agent', 'mike', ?, ?, ?)`
      )
      .bind(
        'msg_amber_2',
        SEED_PROJECT_1_ID,
        '收到！我们要打造兼具精品咖啡馆审美与真实点单闭环的应用。请 @Emma 明确选豆点单与吧台履约双视角流程，@Bob 规划 `orders` 云端集合结构，随后由 @Alex 完成响应式多文件交付。',
        JSON.stringify({
          steps: ['解析精品咖啡点单与吧台队列双角色需求', '确认免登录即用与 D1 云端持久化约束', '向 Emma、Bob、Alex 下发协同开发简报'],
          briefTo: ['emma', 'bob', 'alex'],
        }),
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 3, 'agent', 'emma', ?, ?, ?)`
      )
      .bind(
        'msg_amber_3',
        SEED_PROJECT_1_ID,
        '已收敛核心交互规格：左侧支持「全部 / 浅烘花果 / 中烘醇厚」即时筛选，点选豆卡自动联动右侧表单；右侧出杯队列预置真实订单示例，支持一键切换「手冲闷蒸中 ↔ 已出杯」。',
        JSON.stringify({
          blueprint: cafeBlueprint,
          toolCards: [{ id: 'tc_emma_1', tool: 'plan_prd', label: 'Draft Product Spec & Acceptance Rules', status: 'done' }],
        }),
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 4, 'agent', 'bob', ?, ?, ?)`
      )
      .bind(
        'msg_amber_4',
        SEED_PROJECT_1_ID,
        '架构设计就绪：采用 `index.html` + `styles.css` + `app.js` 分离结构，持久化层绑定 `window.AtomsCloud` 的 `orders` 集合，确保页面刷新或独立发布访问 `/app/amber-roastery` 时数据一致。',
        JSON.stringify({
          toolCards: [{ id: 'tc_bob_1', tool: 'design_schema', label: 'Design AtomsCloud Schema (orders)', target: 'orders', status: 'done' }],
        }),
        now
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 5, 'agent', 'alex', ?, ?, ?)`
      )
      .bind(
        'msg_amber_5',
        SEED_PROJECT_1_ID,
        '已完成「琥珀手冲咖啡馆」v2 版本构建并完成 DOM 与云端存储自检。你现在可以直接在右侧筛选豆单、提交新订单或点击队列按钮出杯，也可以开启「点选改元素」点任意区域让我继续调整！',
        JSON.stringify({
          versionId: v2Id,
          versionNum: 2,
          versionLabel: 'Version 2 · 接入冲煮参数定制与 AtomsCloud 吧台队列',
          toolCards: [
            { id: 'tc_a1', tool: 'write_file', label: 'Write index.html', target: 'index.html', detail: '58 lines', status: 'done' },
            { id: 'tc_a2', tool: 'write_file', label: 'Write styles.css', target: 'styles.css', detail: '112 lines', status: 'done' },
            { id: 'tc_a3', tool: 'write_file', label: 'Write app.js', target: 'app.js', detail: '138 lines', status: 'done' },
            { id: 'tc_a4', tool: 'cloud_bind', label: 'Bind AtomsCloud D1 Store', target: 'orders', status: 'done' },
          ],
        }),
        now
      ),
    // Seed Project 2
    db
      .prepare(
        `INSERT OR IGNORE INTO projects
        (id, workspace_id, title, tagline, status, active_version_id, published_slug, published_version_id, model_id, is_featured, created_at, updated_at)
        VALUES (?, 'public', ?, ?, 'ready', ?, 'sprint-pulse', ?, '@cf/qwen/qwen2.5-coder-32b-instruct', 1, ?, ?)`
      )
      .bind(
        SEED_PROJECT_2_ID,
        'SprintPulse · 敏捷冲刺看板',
        '三栏状态流转 + P0-P2 优先级 + 实时完成率统计与云端持久化',
        sprintV1Id,
        sprintV1Id,
        earlier,
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO versions (id, project_id, version_num, label, summary, blueprint_json, files_json, created_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)`
      )
      .bind(
        sprintV1Id,
        SEED_PROJECT_2_ID,
        'Version 1 · 敏捷三栏看板与云端同步',
        '实现深色工程风三栏看板、快捷建卡与冲刺完成率实时计算。',
        JSON.stringify(sprintBlueprint),
        JSON.stringify(sprintFiles),
        earlier
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO messages (id, project_id, seq, role, agent_id, content, meta_json, created_at)
         VALUES (?, ?, 1, 'user', NULL, ?, '{}', ?),
                (?, ?, 2, 'agent', 'alex', ?, ?, ?)`
      )
      .bind(
        'msg_sp_1',
        SEED_PROJECT_2_ID,
        '做一个深色工程风的研发 Sprint 敏捷冲刺看板，支持快捷添加 P0/P1/P2 任务卡、前后推进状态并持久化到云端。',
        earlier,
        'msg_sp_2',
        SEED_PROJECT_2_ID,
        '已交付 SprintPulse 敏捷冲刺看板 v1，内置 `tasks` 云端集合同步与冲刺完成率自动统计。',
        JSON.stringify({
          versionId: sprintV1Id,
          versionNum: 1,
          versionLabel: 'Version 1 · 敏捷三栏看板与云端同步',
        }),
        earlier
      ),
  ]);
}
