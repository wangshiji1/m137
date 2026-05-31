const { ipcRenderer } = require('electron');

let currentExperiment = null;
let currentTemplate = null;
let currentInstrument = null;
let experiments = [];
let templates = [];
let instruments = [];
let chart = null;
let isConnected = false;
let connectionType = null;
let isReconnecting = false;
let dataCount = 0;
let connectionStartTime = null;
let durationTimer = null;
let statsRefreshTimer = null;
let editingInstrumentId = null;
let editingTemplateId = null;

let THRESHOLDS = {
  ph: { min: 6.5, max: 8.5, warningMin: 6.0, warningMax: 9.0, unit: 'pH' },
  turbidity: { max: 1, warningMax: 3, unit: 'NTU' },
  dissolvedOxygen: { min: 5, warningMin: 3, unit: 'mg/L' },
  ammoniaNitrogen: { max: 0.5, warningMax: 1.0, unit: 'mg/L' }
};

const CHART_MAX_POINTS = 60;
const TABLE_MAX_ROWS = 50;
const TABLE_REFRESH_INTERVAL = 5000;
const STATS_REFRESH_INTERVAL = 10000;

let tableRefreshTimer = null;
let chartUpdateRAF = null;
let pendingChartData = [];
let recordBuffer = [];
const RECORD_FLUSH_INTERVAL = 3000;
let recordFlushTimer = null;
let lastTableData = '';

function showToast(message, type = 'info') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast ${type} show`;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.classList.remove('show');
  }, 3000);
}

function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function startDurationTimer() {
  if (durationTimer) return;
  connectionStartTime = Date.now();
  durationTimer = setInterval(() => {
    const elapsed = Math.floor((Date.now() - connectionStartTime) / 1000);
    const el = document.getElementById('statDuration');
    if (el) el.textContent = formatDuration(elapsed);
  }, 1000);
}

function stopDurationTimer() {
  if (durationTimer) {
    clearInterval(durationTimer);
    durationTimer = null;
  }
  connectionStartTime = null;
  const el = document.getElementById('statDuration');
  if (el) el.textContent = '00:00:00';
}

function checkThreshold(param, value) {
  const t = THRESHOLDS[param];
  if (!t) return 'normal';
  value = parseFloat(value);
  if (t.min !== undefined && value < t.min) return 'danger';
  if (t.max !== undefined && value > t.max) return 'danger';
  if (t.warningMin !== undefined && value < t.warningMin) return 'warning';
  if (t.warningMax !== undefined && value > t.warningMax) return 'warning';
  return 'normal';
}

function updateStatusDisplay() {
  const statusEl = document.getElementById('connectionStatus');
  const indicator = statusEl.querySelector('.status-indicator');
  const text = statusEl.querySelector('.status-text');
  
  if (isReconnecting) {
    indicator.className = 'status-indicator reconnecting';
    text.textContent = '重连中...';
  } else if (isConnected) {
    indicator.className = 'status-indicator connected';
    text.textContent = `已连接 (${connectionType})`;
  } else {
    indicator.className = 'status-indicator disconnected';
    text.textContent = '未连接';
  }
}

function applyTemplate(template) {
  if (!template || !template.thresholds) return;
  currentTemplate = template;
  THRESHOLDS = template.thresholds;
  
  document.getElementById('quickTemplateSelect').value = template.id;
  showToast(`已应用模板: ${template.name}`, 'success');
  
  document.querySelectorAll('.template-item').forEach(item => {
    item.classList.toggle('active', item.dataset.id === template.id);
  });
}

function initChart() {
  const ctx = document.getElementById('dataChart').getContext('2d');
  chart = new Chart(ctx, {
    type: 'line',
    data: {
      datasets: [
        {
          label: 'PH',
          data: [],
          borderColor: '#4CAF50',
          backgroundColor: 'rgba(76, 175, 80, 0.05)',
          tension: 0.3,
          yAxisID: 'y',
          pointRadius: 0,
          borderWidth: 2
        },
        {
          label: '浊度(NTU)',
          data: [],
          borderColor: '#2196F3',
          backgroundColor: 'rgba(33, 150, 243, 0.05)',
          tension: 0.3,
          yAxisID: 'y1',
          pointRadius: 0,
          borderWidth: 2
        },
        {
          label: '溶解氧(mg/L)',
          data: [],
          borderColor: '#9C27B0',
          backgroundColor: 'rgba(156, 39, 176, 0.05)',
          tension: 0.3,
          yAxisID: 'y2',
          pointRadius: 0,
          borderWidth: 2
        },
        {
          label: '氨氮(mg/L)',
          data: [],
          borderColor: '#FF9800',
          backgroundColor: 'rgba(255, 152, 0, 0.05)',
          tension: 0.3,
          yAxisID: 'y3',
          pointRadius: 0,
          borderWidth: 2
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: {
        mode: 'index',
        intersect: false
      },
      scales: {
        x: {
          type: 'time',
          time: {
            displayFormats: {
              second: 'HH:mm:ss',
              minute: 'HH:mm'
            }
          }
        },
        y: {
          type: 'linear',
          display: true,
          position: 'left',
          title: { display: true, text: 'PH' },
          min: 0,
          max: 14
        },
        y1: {
          type: 'linear',
          display: true,
          position: 'right',
          title: { display: true, text: '浊度(NTU)' },
          grid: { drawOnChartArea: false }
        },
        y2: {
          type: 'linear',
          display: false,
          min: 0
        },
        y3: {
          type: 'linear',
          display: false,
          min: 0
        }
      },
      plugins: {
        legend: { position: 'top' },
        decimation: { enabled: true, algorithm: 'lttb', threshold: CHART_MAX_POINTS }
      }
    }
  });
}

function scheduleChartUpdate() {
  if (chartUpdateRAF) return;
  chartUpdateRAF = requestAnimationFrame(() => {
    chartUpdateRAF = null;
    if (pendingChartData.length === 0) return;

    for (const data of pendingChartData) {
      const time = new Date();
      chart.data.datasets[0].data.push({ x: time, y: parseFloat(data.ph) });
      chart.data.datasets[1].data.push({ x: time, y: parseFloat(data.turbidity) });
      chart.data.datasets[2].data.push({ x: time, y: parseFloat(data.dissolvedOxygen) });
      chart.data.datasets[3].data.push({ x: time, y: parseFloat(data.ammoniaNitrogen) });
    }

    chart.data.datasets.forEach(ds => {
      if (ds.data.length > CHART_MAX_POINTS) {
        ds.data = ds.data.slice(-CHART_MAX_POINTS);
      }
    });

    pendingChartData = [];
    chart.update('none');
  });
}

function updateDataCards(data) {
  document.getElementById('phValue').textContent = data.ph;
  document.getElementById('turbidityValue').textContent = data.turbidity;
  document.getElementById('doValue').textContent = data.dissolvedOxygen;
  document.getElementById('nh3nValue').textContent = data.ammoniaNitrogen;

  const params = [
    { key: 'ph', statusId: 'phStatus', value: data.ph },
    { key: 'turbidity', statusId: 'turbidityStatus', value: data.turbidity },
    { key: 'dissolvedOxygen', statusId: 'doStatus', value: data.dissolvedOxygen },
    { key: 'ammoniaNitrogen', statusId: 'nh3nStatus', value: data.ammoniaNitrogen }
  ];
  const statusMap = { normal: '正常', warning: '注意', danger: '异常' };

  for (const p of params) {
    const status = checkThreshold(p.key, p.value);
    const el = document.getElementById(p.statusId);
    if (el) {
      el.textContent = statusMap[status];
      el.className = `card-status ${status}`;
    }
  }
}

function bufferRecord(data) {
  if (!currentExperiment) return;
  recordBuffer.push({
    experimentId: currentExperiment.id,
    instrumentId: currentInstrument?.id,
    ph: data.ph,
    turbidity: data.turbidity,
    dissolvedOxygen: data.dissolvedOxygen,
    ammoniaNitrogen: data.ammoniaNitrogen,
    source: connectionType,
    anomaly: checkThreshold('ph', data.ph) === 'danger' ||
             checkThreshold('turbidity', data.turbidity) === 'danger' ||
             checkThreshold('dissolvedOxygen', data.dissolvedOxygen) === 'danger' ||
             checkThreshold('ammoniaNitrogen', data.ammoniaNitrogen) === 'danger'
  });
}

async function flushRecordBuffer() {
  if (recordBuffer.length === 0) return;
  const batch = [...recordBuffer];
  recordBuffer = [];
  try {
    await ipcRenderer.invoke('db-save-records-batch', batch);
  } catch (e) {
    recordBuffer = [...batch, ...recordBuffer];
  }
}

function startRecordFlushTimer() {
  if (recordFlushTimer) return;
  recordFlushTimer = setInterval(flushRecordBuffer, RECORD_FLUSH_INTERVAL);
}

function handleData(data) {
  dataCount++;
  updateDataCards(data);
  
  pendingChartData.push(data);
  scheduleChartUpdate();

  bufferRecord(data);

  const dataCountEl = document.getElementById('dataCount');
  if (dataCountEl) dataCountEl.textContent = dataCount;
}

async function refreshDataTable() {
  const filter = {
    experimentId: document.getElementById('filterExperiment').value || currentExperiment?.id,
    instrumentId: document.getElementById('filterInstrument').value,
    startTime: document.getElementById('filterStartTime').value,
    endTime: document.getElementById('filterEndTime').value
  };

  const records = await ipcRenderer.invoke('db-get-records', filter);
  const tbody = document.getElementById('dataTableBody');
  
  if (records.length === 0) {
    const html = '<tr><td colspan="7" class="empty-text">暂无数据</td></tr>';
    if (lastTableData !== html) {
      tbody.innerHTML = html;
      lastTableData = html;
    }
    return;
  }

  const displayRecords = records.slice(-TABLE_MAX_ROWS).reverse();
  const instMap = {};
  instruments.forEach(i => instMap[i.id] = i.name);

  const html = displayRecords.map(r => {
    const anomaly = r.anomaly ? ' class="anomaly-row"' : '';
    const instName = r.instrumentId ? (instMap[r.instrumentId] || '-') : '-';
    const status = r.anomaly ? '异常' : '正常';
    const statusClass = r.anomaly ? 'status-anomaly' : 'status-normal';
    return `<tr${anomaly}>
      <td>${new Date(r.timestamp).toLocaleString('zh-CN')}</td>
      <td>${r.ph}</td>
      <td>${r.turbidity}</td>
      <td>${r.dissolvedOxygen}</td>
      <td>${r.ammoniaNitrogen}</td>
      <td>${instName}</td>
      <td class="${statusClass}">${status}</td>
    </tr>`;
  }).join('');

  if (lastTableData !== html) {
    tbody.innerHTML = html;
    lastTableData = html;
  }
}

function startTableRefreshTimer() {
  if (tableRefreshTimer) return;
  tableRefreshTimer = setInterval(refreshDataTable, TABLE_REFRESH_INTERVAL);
}

async function refreshStatistics() {
  const filter = {
    experimentId: currentExperiment?.id
  };

  const range = document.getElementById('statsRange')?.value || '100';
  if (range !== 'all') {
    const records = await ipcRenderer.invoke('db-get-records', filter);
    const n = parseInt(range);
    if (records.length > n && records.length > 0) {
      const startIdx = records.length - n;
      filter._startIdx = startIdx;
    }
  }

  const result = await ipcRenderer.invoke('db-get-statistics', filter);
  if (!result.stats) return;

  const statItems = [
    { key: 'ph', prefix: 'ph' },
    { key: 'turbidity', prefix: 'turb' },
    { key: 'dissolvedOxygen', prefix: 'do' },
    { key: 'ammoniaNitrogen', prefix: 'nh3n' }
  ];

  statItems.forEach(({ key, prefix }) => {
    const stats = result.stats[key];
    if (!stats) return;
    
    const meanEl = document.getElementById(`${prefix}Mean`);
    const minMaxEl = document.getElementById(`${prefix}MinMax`);
    const medianEl = document.getElementById(`${prefix}Median`);
    const trendEl = document.getElementById(`${prefix}Trend`);

    if (meanEl) meanEl.textContent = stats.mean.toFixed(2);
    if (minMaxEl) minMaxEl.textContent = `${stats.min.toFixed(2)}~${stats.max.toFixed(2)}`;
    if (medianEl) medianEl.textContent = stats.median.toFixed(2);
    if (trendEl) {
      const trendIcons = { rising: '↑', falling: '↓', stable: '→' };
      trendEl.textContent = trendIcons[stats.trendDirection] || '-';
      trendEl.className = `stat-mini-val trend-icon ${stats.trendDirection}`;
    }
  });

  const statTotalEl = document.getElementById('statTotal');
  const statAnomalyEl = document.getElementById('statAnomaly');
  const statPendingEl = document.getElementById('statPending');
  
  if (statTotalEl) statTotalEl.textContent = result.recordCount;
  if (statAnomalyEl) statAnomalyEl.textContent = result.anomalyCount;
}

function startStatsRefreshTimer() {
  if (statsRefreshTimer) return;
  statsRefreshTimer = setInterval(refreshStatistics, STATS_REFRESH_INTERVAL);
}

async function refreshSerialPorts() {
  const ports = await ipcRenderer.invoke('serial-list-ports');
  const select = document.getElementById('serialPortSelect');
  select.innerHTML = '<option value="">请选择串口</option>';
  
  if (ports && !ports.error) {
    ports.forEach(port => {
      const option = document.createElement('option');
      option.value = port.path;
      option.textContent = `${port.path} (${port.manufacturer || '未知设备'})`;
      select.appendChild(option);
    });
  }
}

async function connectSerial() {
  const path = document.getElementById('serialPortSelect').value;
  const baudRate = parseInt(document.getElementById('baudRate').value);
  
  if (!path) {
    showToast('请选择串口', 'error');
    return;
  }

  const result = await ipcRenderer.invoke('serial-connect', { path, baudRate });
  if (result.success) {
    isConnected = true;
    connectionType = '串口';
    updateStatusDisplay();
    document.getElementById('disconnectBtn').classList.remove('hidden');
    startDurationTimer();
    showToast('串口连接成功', 'success');
  } else {
    showToast('连接失败: ' + result.error, 'error');
  }
}

async function connectTcp() {
  const host = document.getElementById('tcpHost').value;
  const port = parseInt(document.getElementById('tcpPort').value);
  
  if (!host) {
    showToast('请输入IP地址', 'error');
    return;
  }

  const result = await ipcRenderer.invoke('tcp-connect', { host, port });
  if (result.success) {
    isConnected = true;
    connectionType = '网口';
    updateStatusDisplay();
    document.getElementById('disconnectBtn').classList.remove('hidden');
    startDurationTimer();
    showToast('网口连接成功', 'success');
  } else {
    showToast('连接失败: ' + result.error, 'error');
  }
}

async function startSimulate() {
  const intervalInput = document.getElementById('simulateInterval');
  const interval = intervalInput ? parseInt(intervalInput.value) || 2000 : 2000;
  const result = await ipcRenderer.invoke('serial-start-simulate', interval);
  if (result.success) {
    isConnected = true;
    connectionType = '模拟';
    updateStatusDisplay();
    document.getElementById('disconnectBtn').classList.remove('hidden');
    startDurationTimer();
    showToast('模拟数据已开始', 'success');
  }
}

async function disconnect() {
  if (connectionType === '串口') {
    await ipcRenderer.invoke('serial-disconnect');
  } else if (connectionType === '网口') {
    await ipcRenderer.invoke('tcp-disconnect');
  } else if (connectionType === '模拟') {
    await ipcRenderer.invoke('serial-stop-simulate');
  }
  
  await flushRecordBuffer();
  await ipcRenderer.invoke('db-force-save');
  
  isConnected = false;
  connectionType = null;
  isReconnecting = false;
  updateStatusDisplay();
  stopDurationTimer();
  document.getElementById('disconnectBtn').classList.add('hidden');
  showToast('已断开连接', 'info');
}

async function loadTemplates() {
  templates = await ipcRenderer.invoke('db-get-templates');
  
  const quickSelect = document.getElementById('quickTemplateSelect');
  quickSelect.innerHTML = '<option value="">选择检测模板</option>';
  templates.forEach(t => {
    quickSelect.innerHTML += `<option value="${t.id}">${t.name}</option>`;
  });

  const expTemplateSelect = document.getElementById('expTemplate');
  expTemplateSelect.innerHTML = '';
  templates.forEach(t => {
    expTemplateSelect.innerHTML += `<option value="${t.id}">${t.name}</option>`;
  });

  const list = document.getElementById('templateList');
  list.innerHTML = templates.map(t => `
    <div class="template-item ${t.isDefault ? 'default' : ''} ${currentTemplate?.id === t.id ? 'active' : ''}" data-id="${t.id}">
      <div class="template-name">${t.name}</div>
      <div class="template-desc">${t.description || ''}</div>
      <div class="template-params">
        <span class="template-param">PH ${t.thresholds.ph.min}-${t.thresholds.ph.max}</span>
        <span class="template-param">浊度 ≤${t.thresholds.turbidity.max}</span>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('.template-item').forEach(item => {
    item.onclick = () => {
      const t = templates.find(x => x.id === item.dataset.id);
      if (t) applyTemplate(t);
    };
    item.ondblclick = () => {
      const t = templates.find(x => x.id === item.dataset.id);
      if (t && !t.isDefault) openTemplateModal(t);
    };
  });

  if (currentTemplate) {
    quickSelect.value = currentTemplate.id;
  } else if (templates.length > 0) {
    applyTemplate(templates[0]);
  }
}

function openTemplateModal(template = null) {
  editingTemplateId = template?.id || null;
  document.getElementById('templateModalTitle').textContent = template ? '编辑模板' : '创建参数模板';
  
  if (template) {
    document.getElementById('tplName').value = template.name;
    document.getElementById('tplDescription').value = template.description || '';
    document.getElementById('tplPhMin').value = template.thresholds.ph.min;
    document.getElementById('tplPhMax').value = template.thresholds.ph.max;
    document.getElementById('tplPhWarnMin').value = template.thresholds.ph.warningMin;
    document.getElementById('tplPhWarnMax').value = template.thresholds.ph.warningMax;
    document.getElementById('tplTurbMax').value = template.thresholds.turbidity.max;
    document.getElementById('tplTurbWarnMax').value = template.thresholds.turbidity.warningMax;
    document.getElementById('tplDoMin').value = template.thresholds.dissolvedOxygen.min;
    document.getElementById('tplDoWarnMin').value = template.thresholds.dissolvedOxygen.warningMin;
    document.getElementById('tplNh3nMax').value = template.thresholds.ammoniaNitrogen.max;
    document.getElementById('tplNh3nWarnMax').value = template.thresholds.ammoniaNitrogen.warningMax;
  } else {
    document.getElementById('tplName').value = '';
    document.getElementById('tplDescription').value = '';
  }
  
  document.getElementById('templateModal').classList.remove('hidden');
}

async function saveTemplate() {
  const name = document.getElementById('tplName').value.trim();
  if (!name) {
    showToast('请输入模板名称', 'error');
    return;
  }

  const thresholds = {
    ph: {
      min: parseFloat(document.getElementById('tplPhMin').value),
      max: parseFloat(document.getElementById('tplPhMax').value),
      warningMin: parseFloat(document.getElementById('tplPhWarnMin').value),
      warningMax: parseFloat(document.getElementById('tplPhWarnMax').value),
      unit: 'pH'
    },
    turbidity: {
      max: parseFloat(document.getElementById('tplTurbMax').value),
      warningMax: parseFloat(document.getElementById('tplTurbWarnMax').value),
      unit: 'NTU'
    },
    dissolvedOxygen: {
      min: parseFloat(document.getElementById('tplDoMin').value),
      warningMin: parseFloat(document.getElementById('tplDoWarnMin').value),
      unit: 'mg/L'
    },
    ammoniaNitrogen: {
      max: parseFloat(document.getElementById('tplNh3nMax').value),
      warningMax: parseFloat(document.getElementById('tplNh3nWarnMax').value),
      unit: 'mg/L'
    }
  };

  if (editingTemplateId) {
    await ipcRenderer.invoke('db-update-template', editingTemplateId, { name, description: document.getElementById('tplDescription').value, thresholds });
  } else {
    await ipcRenderer.invoke('db-create-template', { name, description: document.getElementById('tplDescription').value, thresholds });
  }

  document.getElementById('templateModal').classList.add('hidden');
  await loadTemplates();
  showToast('模板保存成功', 'success');
}

async function loadInstruments() {
  instruments = await ipcRenderer.invoke('db-get-instruments');
  
  const groups = await ipcRenderer.invoke('db-get-instrument-groups');
  const groupFilter = document.getElementById('instrumentGroupFilter');
  groupFilter.innerHTML = '<option value="">全部分组</option>';
  groups.forEach(g => groupFilter.innerHTML += `<option value="${g}">${g}</option>`);

  const instFilter = document.getElementById('filterInstrument');
  instFilter.innerHTML = '<option value="">全部仪器</option>';
  instruments.forEach(i => instFilter.innerHTML += `<option value="${i.id}">${i.name}</option>`);

  const expInstContainer = document.getElementById('expInstruments');
  expInstContainer.innerHTML = instruments.map(i => 
    `<label><input type="checkbox" value="${i.id}"> ${i.name}</label>`
  ).join('');

  const instGroupSelect = document.getElementById('instGroup');
  instGroupSelect.innerHTML = '<option value="未分组">未分组</option>';
  groups.forEach(g => instGroupSelect.innerHTML += `<option value="${g}">${g}</option>`);

  renderInstrumentList();
}

function renderInstrumentList() {
  const filter = document.getElementById('instrumentGroupFilter').value;
  const list = document.getElementById('instrumentList');
  const filtered = filter ? instruments.filter(i => i.group === filter) : instruments;

  list.innerHTML = filtered.map(i => `
    <div class="instrument-item ${i.status}" data-id="${i.id}">
      <div class="instrument-name">${i.name}</div>
      <div class="instrument-meta">${i.model || ''} · ${i.connectionType === 'serial' ? '串口' : '网口'}</div>
      <span class="instrument-group-tag">${i.group}</span>
      <div class="instrument-actions">
        <button class="btn-sm" onclick="editInstrument('${i.id}')">编辑</button>
        <button class="btn-sm btn-primary" onclick="connectInstrument('${i.id}')">连接</button>
      </div>
    </div>
  `).join('');
}

window.editInstrument = async function(id) {
  const inst = instruments.find(i => i.id === id);
  if (!inst) return;

  editingInstrumentId = id;
  document.getElementById('instrumentModalTitle').textContent = '编辑仪器';
  document.getElementById('instName').value = inst.name;
  document.getElementById('instModel').value = inst.model || '';
  document.getElementById('instGroup').value = inst.group;
  document.getElementById('instConnType').value = inst.connectionType;
  document.getElementById('instSerialPort').value = inst.config?.path || '';
  document.getElementById('instBaudRate').value = inst.config?.baudRate || 9600;
  document.getElementById('instTcpHost').value = inst.config?.host || '';
  document.getElementById('instTcpPort').value = inst.config?.port || 502;

  document.querySelectorAll('#instrumentModal .checkbox-group input[type="checkbox"]').forEach(cb => {
    cb.checked = inst.parameters?.includes(cb.value) || false;
  });

  toggleConnTypeConfig(inst.connectionType);
  document.getElementById('instrumentModal').classList.remove('hidden');
};

window.connectInstrument = async function(id) {
  const inst = instruments.find(i => i.id === id);
  if (!inst) return;

  currentInstrument = inst;

  if (inst.connectionType === 'serial') {
    if (inst.config?.path) {
      document.getElementById('serialPortSelect').value = inst.config.path;
    }
    if (inst.config?.baudRate) {
      document.getElementById('baudRate').value = inst.config.baudRate;
    }
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.nav-tab[data-panel="connect"]').classList.add('active');
    document.querySelectorAll('.nav-panel').forEach(p => p.classList.add('hidden'));
    document.getElementById('connect-panel').classList.remove('hidden');
    document.querySelectorAll('.tab-btn').forEach(t => t.classList.remove('active'));
    document.querySelector('.tab-btn[data-tab="serial"]').classList.add('active');
    document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
    document.getElementById('serial-tab').classList.remove('hidden');
    showToast(`已选择仪器: ${inst.name}`, 'info');
  } else {
    if (inst.config?.host) {
      document.getElementById('tcpHost').value = inst.config.host;
    }
    if (inst.config?.port) {
      document.getElementById('tcpPort').value = inst.config.port;
    }
    document.querySelectorAll('.nav-tab').forEach(t => t.classList.remove('active'));
    document.querySelector('.nav-tab[data-panel="connect"]').classList.add('active');
    document.querySelectorAll('.nav-panel').forEach(p => p.classList.add('hidden'));
    document.getElementById('connect-panel').classList.remove('hidden');
    document.querySelectorAll('.tab-btn').forEach(t => t.classList.remove('active'));
    document.querySelector('.tab-btn[data-tab="tcp"]').classList.add('active');
    document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
    document.getElementById('tcp-tab').classList.remove('hidden');
    showToast(`已选择仪器: ${inst.name}`, 'info');
  }
};

function toggleConnTypeConfig(type) {
  if (type === 'serial') {
    document.getElementById('serialConfigSection').classList.remove('hidden');
    document.getElementById('tcpConfigSection').classList.add('hidden');
  } else {
    document.getElementById('serialConfigSection').classList.add('hidden');
    document.getElementById('tcpConfigSection').classList.remove('hidden');
  }
}

async function saveInstrument() {
  const name = document.getElementById('instName').value.trim();
  if (!name) {
    showToast('请输入仪器名称', 'error');
    return;
  }

  const newGroup = document.getElementById('newInstGroupName').value.trim();
  const group = newGroup || document.getElementById('instGroup').value;
  const connectionType = document.getElementById('instConnType').value;

  const parameters = [];
  document.querySelectorAll('#instrumentModal .checkbox-group input[type="checkbox"]:checked').forEach(cb => {
    parameters.push(cb.value);
  });

  const config = connectionType === 'serial' ? {
    path: document.getElementById('instSerialPort').value,
    baudRate: parseInt(document.getElementById('instBaudRate').value) || 9600
  } : {
    host: document.getElementById('instTcpHost').value,
    port: parseInt(document.getElementById('instTcpPort').value) || 502
  };

  if (editingInstrumentId) {
    await ipcRenderer.invoke('db-update-instrument', editingInstrumentId, {
      name, model: document.getElementById('instModel').value, group, connectionType, parameters, config
    });
  } else {
    await ipcRenderer.invoke('db-create-instrument', {
      name, model: document.getElementById('instModel').value, group, connectionType, parameters, config
    });
  }

  document.getElementById('instrumentModal').classList.add('hidden');
  document.getElementById('newInstGroupName').value = '';
  await loadInstruments();
  showToast('仪器保存成功', 'success');
}

async function loadExperiments() {
  experiments = await ipcRenderer.invoke('db-get-experiments');
  const list = document.getElementById('experimentList');
  list.innerHTML = '';
  
  experiments.forEach(exp => {
    const tpl = templates.find(t => t.id === exp.templateId);
    const item = document.createElement('div');
    item.className = `experiment-item ${currentExperiment?.id === exp.id ? 'active' : ''}`;
    item.innerHTML = `
      <div class="exp-title">${exp.name}</div>
      <div class="exp-meta">${new Date(exp.createdAt).toLocaleDateString('zh-CN')}</div>
      <span class="exp-group">${exp.group}</span>
      ${tpl ? `<span class="instrument-group-tag">${tpl.name}</span>` : ''}
    `;
    item.onclick = () => selectExperiment(exp);
    list.appendChild(item);
  });

  const filterSelect = document.getElementById('filterExperiment');
  filterSelect.innerHTML = '<option value="">全部实验</option>';
  experiments.forEach(exp => {
    filterSelect.innerHTML += `<option value="${exp.id}">${exp.name}</option>`;
  });

  const groups = await ipcRenderer.invoke('db-get-groups');
  const groupSelect = document.getElementById('filterGroup');
  groupSelect.innerHTML = '<option value="">全部分组</option>';
  groups.forEach(g => groupSelect.innerHTML += `<option value="${g}">${g}</option>`);

  const expGroupSelect = document.getElementById('expGroup');
  expGroupSelect.innerHTML = '<option value="默认组">默认组</option>';
  groups.forEach(g => {
    if (g !== '默认组') expGroupSelect.innerHTML += `<option value="${g}">${g}</option>`;
  });
}

function selectExperiment(exp) {
  currentExperiment = exp;
  document.querySelector('.current-experiment .exp-name').textContent = exp.name;
  
  if (exp.templateId) {
    const tpl = templates.find(t => t.id === exp.templateId);
    if (tpl && currentTemplate?.id !== tpl.id) {
      applyTemplate(tpl);
    }
  }
  
  loadExperiments();
  loadNotes();
  refreshDataTable();
  refreshStatistics();
  showToast(`已选择实验: ${exp.name}`, 'info');
}

async function createExperiment() {
  const name = document.getElementById('expName').value.trim();
  const newGroup = document.getElementById('newGroupName').value.trim();
  const group = newGroup || document.getElementById('expGroup').value;
  const templateId = document.getElementById('expTemplate').value;
  const description = document.getElementById('expDescription').value.trim();

  const instrumentIds = [];
  document.querySelectorAll('#expInstruments input[type="checkbox"]:checked').forEach(cb => {
    instrumentIds.push(cb.value);
  });

  if (!name) {
    showToast('请输入实验名称', 'error');
    return;
  }

  const exp = await ipcRenderer.invoke('db-create-experiment', { 
    name, group, description, templateId, instrumentIds 
  });
  
  document.getElementById('experimentModal').classList.add('hidden');
  document.getElementById('expName').value = '';
  document.getElementById('newGroupName').value = '';
  document.getElementById('expDescription').value = '';
  
  await loadExperiments();
  selectExperiment(exp);
  showToast('实验创建成功', 'success');
}

async function addNote() {
  const content = document.getElementById('noteInput').value.trim();
  if (!content) {
    showToast('请输入备注内容', 'error');
    return;
  }
  if (!currentExperiment) {
    showToast('请先选择实验', 'error');
    return;
  }

  await ipcRenderer.invoke('db-add-note', { experimentId: currentExperiment.id, content });
  
  document.getElementById('noteInput').value = '';
  await loadNotes();
  showToast('备注添加成功', 'success');
}

async function loadNotes() {
  if (!currentExperiment) return;
  
  const notes = await ipcRenderer.invoke('db-get-notes', currentExperiment.id);
  const list = document.getElementById('notesList');
  
  if (notes.length === 0) {
    list.innerHTML = '<p class="empty-text">暂无备注</p>';
    return;
  }

  list.innerHTML = notes.map(note => `
    <div class="note-item">
      <div class="note-content">${note.content}</div>
      <div class="note-time">${new Date(note.createdAt).toLocaleString('zh-CN')}</div>
    </div>
  `).join('');
}

async function exportExcel() {
  const filter = {
    experimentId: document.getElementById('filterExperiment').value || currentExperiment?.id,
    instrumentId: document.getElementById('filterInstrument').value,
    startTime: document.getElementById('filterStartTime').value,
    endTime: document.getElementById('filterEndTime').value
  };

  await flushRecordBuffer();
  await ipcRenderer.invoke('db-force-save');

  const records = await ipcRenderer.invoke('db-get-records', filter);
  const exp = experiments.find(e => e.id === filter.experimentId);
  
  const result = await ipcRenderer.invoke('export-excel', { records, experiment: exp, template: currentTemplate });
  if (result.success) {
    showToast(`导出成功: ${result.path}`, 'success');
  } else if (!result.canceled) {
    showToast('导出失败: ' + result.error, 'error');
  }
}

async function exportPdf() {
  const filter = {
    experimentId: document.getElementById('filterExperiment').value || currentExperiment?.id,
    instrumentId: document.getElementById('filterInstrument').value,
    startTime: document.getElementById('filterStartTime').value,
    endTime: document.getElementById('filterEndTime').value
  };

  await flushRecordBuffer();
  await ipcRenderer.invoke('db-force-save');

  const records = await ipcRenderer.invoke('db-get-records', filter);
  const exp = experiments.find(e => e.id === filter.experimentId);
  
  const result = await ipcRenderer.invoke('export-pdf', { records, experiment: exp, template: currentTemplate });
  if (result.success) {
    showToast(`导出成功: ${result.path}`, 'success');
  } else if (!result.canceled) {
    showToast('导出失败: ' + result.error, 'error');
  }
}

function initEvents() {
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.nav-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.nav-panel').forEach(p => p.classList.add('hidden'));
      document.getElementById(btn.dataset.panel + '-panel').classList.remove('hidden');
    };
  });

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.tab-content').forEach(c => c.classList.add('hidden'));
      document.getElementById(btn.dataset.tab + '-tab').classList.remove('hidden');
    };
  });

  document.getElementById('quickTemplateSelect').onchange = (e) => {
    const t = templates.find(x => x.id === e.target.value);
    if (t) applyTemplate(t);
  };

  document.getElementById('refreshPorts').onclick = refreshSerialPorts;
  document.getElementById('connectSerial').onclick = connectSerial;
  document.getElementById('connectTcp').onclick = connectTcp;
  document.getElementById('startSimulate').onclick = startSimulate;
  document.getElementById('disconnectBtn').onclick = disconnect;

  document.getElementById('addInstrumentBtn').onclick = () => {
    editingInstrumentId = null;
    document.getElementById('instrumentModalTitle').textContent = '添加仪器';
    document.getElementById('instName').value = '';
    document.getElementById('instModel').value = '';
    document.getElementById('newInstGroupName').value = '';
    document.getElementById('instConnType').value = 'serial';
    toggleConnTypeConfig('serial');
    document.getElementById('instrumentModal').classList.remove('hidden');
  };
  document.getElementById('saveInstrument').onclick = saveInstrument;
  document.getElementById('instConnType').onchange = (e) => toggleConnTypeConfig(e.target.value);

  document.getElementById('instrumentGroupFilter').onchange = renderInstrumentList;

  document.getElementById('addTemplateBtn').onclick = () => openTemplateModal();
  document.getElementById('saveTemplate').onclick = saveTemplate;

  document.getElementById('newExperiment').onclick = () => {
    document.getElementById('experimentModal').classList.remove('hidden');
  };
  document.getElementById('createExperiment').onclick = createExperiment;
  
  document.querySelectorAll('[data-modal]').forEach(btn => {
    btn.onclick = () => document.getElementById(btn.dataset.modal).classList.add('hidden');
  });

  document.getElementById('addNote').onclick = addNote;
  document.getElementById('refreshTable').onclick = refreshDataTable;
  document.getElementById('applyFilter').onclick = refreshDataTable;
  document.getElementById('refreshStats').onclick = refreshStatistics;
  document.getElementById('exportExcel').onclick = exportExcel;
  document.getElementById('exportPdf').onclick = exportPdf;

  document.querySelectorAll('.chart-controls input').forEach(cb => {
    cb.onchange = () => {
      const paramMap = { ph: 0, turbidity: 1, dissolvedOxygen: 2, ammoniaNitrogen: 3 };
      const idx = paramMap[cb.dataset.param];
      chart.data.datasets[idx].hidden = !cb.checked;
      chart.update();
    };
  });

  ipcRenderer.on('serial-data', (event, data) => handleData(data));
  ipcRenderer.on('tcp-data', (event, data) => handleData(data));
  
  ipcRenderer.on('serial-connected', () => {
    isConnected = true;
    isReconnecting = false;
    connectionType = '串口';
    updateStatusDisplay();
    startDurationTimer();
    showToast('串口已连接', 'success');
  });
  
  ipcRenderer.on('serial-disconnected', (event, info) => {
    isConnected = false;
    updateStatusDisplay();
    if (info?.canReconnect) {
      isReconnecting = true;
      updateStatusDisplay();
      showToast('串口断开，正在尝试重连...', 'error');
    } else {
      stopDurationTimer();
      document.getElementById('disconnectBtn').classList.add('hidden');
    }
  });
  
  ipcRenderer.on('serial-reconnecting', (event, info) => {
    isReconnecting = true;
    updateStatusDisplay();
    const reconnectInfo = document.getElementById('reconnectInfo');
    if (reconnectInfo) {
      reconnectInfo.textContent = `第${info.attempt}/${info.maxAttempts}次 (${(info.delay/1000).toFixed(1)}s)`;
      reconnectInfo.classList.remove('hidden');
    }
  });

  ipcRenderer.on('serial-reconnect-failed', () => {
    isReconnecting = false;
    updateStatusDisplay();
    const reconnectInfo = document.getElementById('reconnectInfo');
    if (reconnectInfo) reconnectInfo.classList.add('hidden');
    stopDurationTimer();
    showToast('串口重连失败，请手动重连', 'error');
    document.getElementById('disconnectBtn').classList.add('hidden');
  });

  ipcRenderer.on('serial-info', (event, info) => showToast(info.message, 'info'));
  ipcRenderer.on('serial-error', (event, error) => showToast('串口错误: ' + error, 'error'));

  ipcRenderer.on('tcp-connected', () => {
    isConnected = true;
    isReconnecting = false;
    connectionType = '网口';
    updateStatusDisplay();
    startDurationTimer();
    showToast('网口已连接', 'success');
  });
  
  ipcRenderer.on('tcp-disconnected', (event, info) => {
    isConnected = false;
    updateStatusDisplay();
    if (info?.canReconnect) {
      isReconnecting = true;
      updateStatusDisplay();
      showToast('网口断开，正在尝试重连...', 'error');
    } else {
      stopDurationTimer();
      document.getElementById('disconnectBtn').classList.add('hidden');
    }
  });

  ipcRenderer.on('tcp-reconnecting', (event, info) => {
    isReconnecting = true;
    updateStatusDisplay();
    const reconnectInfo = document.getElementById('reconnectInfo');
    if (reconnectInfo) {
      reconnectInfo.textContent = `第${info.attempt}/${info.maxAttempts}次 (${(info.delay/1000).toFixed(1)}s)`;
      reconnectInfo.classList.remove('hidden');
    }
  });

  ipcRenderer.on('tcp-reconnect-failed', () => {
    isReconnecting = false;
    updateStatusDisplay();
    const reconnectInfo = document.getElementById('reconnectInfo');
    if (reconnectInfo) reconnectInfo.classList.add('hidden');
    stopDurationTimer();
    showToast('网口重连失败，请手动重连', 'error');
    document.getElementById('disconnectBtn').classList.add('hidden');
  });

  ipcRenderer.on('tcp-info', (event, info) => showToast(info.message, 'info'));
  ipcRenderer.on('tcp-error', (event, error) => showToast('网络错误: ' + error, 'error'));

  window.addEventListener('beforeunload', async () => {
    await flushRecordBuffer();
    await ipcRenderer.invoke('db-force-save');
  });
}

async function init() {
  const userDataPath = await ipcRenderer.invoke('get-app-path');
  await ipcRenderer.invoke('db-init', userDataPath);
  
  initChart();
  initEvents();
  startRecordFlushTimer();
  startTableRefreshTimer();
  startStatsRefreshTimer();
  
  await refreshSerialPorts();
  await loadTemplates();
  await loadInstruments();
  await loadExperiments();
  await refreshDataTable();
  await refreshStatistics();
}

init();
