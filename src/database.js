const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const CryptoJS = require('crypto-js');

const ENCRYPTION_KEY = 'WaterLab@2024#SecureKey';
let dbPath = '';
let experiments = [];
let records = [];
let notes = [];
let templates = [];
let instruments = [];
let pendingRecords = [];
let saveTimer = null;
const SAVE_DEBOUNCE_MS = 3000;
const MAX_PENDING_RECORDS = 50;
let isSaving = false;

function initDatabase(userDataPath) {
  dbPath = path.join(userDataPath, 'waterlab.db');
  loadDatabase();
  initDefaultTemplates();
  initDefaultInstruments();
}

function initDefaultTemplates() {
  if (templates.length === 0) {
    templates = [
      {
        id: 'default_drinking',
        name: '饮用水检测标准',
        description: 'GB5749-2006生活饮用水卫生标准',
        isDefault: true,
        thresholds: {
          ph: { min: 6.5, max: 8.5, warningMin: 6.0, warningMax: 9.0, unit: 'pH' },
          turbidity: { max: 1, warningMax: 3, unit: 'NTU' },
          dissolvedOxygen: { min: 5, warningMin: 3, unit: 'mg/L' },
          ammoniaNitrogen: { max: 0.5, warningMax: 1.0, unit: 'mg/L' }
        },
        createdAt: new Date().toISOString()
      },
      {
        id: 'default_surface',
        name: '地表水检测标准',
        description: 'GB3838-2002地表水环境质量标准Ⅲ类',
        isDefault: true,
        thresholds: {
          ph: { min: 6, max: 9, warningMin: 5.5, warningMax: 9.5, unit: 'pH' },
          turbidity: { max: 3, warningMax: 5, unit: 'NTU' },
          dissolvedOxygen: { min: 5, warningMin: 3, unit: 'mg/L' },
          ammoniaNitrogen: { max: 1.0, warningMax: 1.5, unit: 'mg/L' }
        },
        createdAt: new Date().toISOString()
      },
      {
        id: 'default_sewage',
        name: '污水排放标准',
        description: 'GB8978-1996污水综合排放标准一级',
        isDefault: true,
        thresholds: {
          ph: { min: 6, max: 9, warningMin: 5.5, warningMax: 9.5, unit: 'pH' },
          turbidity: { max: 70, warningMax: 100, unit: 'NTU' },
          dissolvedOxygen: { min: 2, warningMin: 1, unit: 'mg/L' },
          ammoniaNitrogen: { max: 15, warningMax: 25, unit: 'mg/L' }
        },
        createdAt: new Date().toISOString()
      },
      {
        id: 'default_aquaculture',
        name: '水产养殖标准',
        description: 'GB11607-89渔业水质标准',
        isDefault: true,
        thresholds: {
          ph: { min: 6.5, max: 8.5, warningMin: 6.0, warningMax: 9.0, unit: 'pH' },
          turbidity: { max: 10, warningMax: 20, unit: 'NTU' },
          dissolvedOxygen: { min: 5, warningMin: 3, unit: 'mg/L' },
          ammoniaNitrogen: { max: 0.02, warningMax: 0.05, unit: 'mg/L' }
        },
        createdAt: new Date().toISOString()
      }
    ];
  }
}

function initDefaultInstruments() {
  if (instruments.length === 0) {
    instruments = [
      {
        id: 'inst_1',
        name: 'PH-200水质检测仪',
        model: 'PH-200',
        group: '检测室A组',
        connectionType: 'serial',
        config: { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' },
        status: 'offline',
        parameters: ['ph', 'temperature'],
        createdAt: new Date().toISOString()
      },
      {
        id: 'inst_2',
        name: 'TSS-500浊度仪',
        model: 'TSS-500',
        group: '检测室A组',
        connectionType: 'serial',
        config: { baudRate: 19200 },
        status: 'offline',
        parameters: ['turbidity'],
        createdAt: new Date().toISOString()
      },
      {
        id: 'inst_3',
        name: 'DO-600溶解氧仪',
        model: 'DO-600',
        group: '检测室B组',
        connectionType: 'tcp',
        config: { host: '192.168.1.101', port: 502 },
        status: 'offline',
        parameters: ['dissolvedOxygen', 'temperature'],
        createdAt: new Date().toISOString()
      },
      {
        id: 'inst_4',
        name: 'NH3N-800氨氮分析仪',
        model: 'NH3N-800',
        group: '检测室B组',
        connectionType: 'tcp',
        config: { host: '192.168.1.102', port: 503 },
        status: 'offline',
        parameters: ['ammoniaNitrogen'],
        createdAt: new Date().toISOString()
      }
    ];
  }
}

function encrypt(data) {
  return CryptoJS.AES.encrypt(JSON.stringify(data), ENCRYPTION_KEY).toString();
}

function decrypt(encrypted) {
  try {
    const bytes = CryptoJS.AES.decrypt(encrypted, ENCRYPTION_KEY);
    return JSON.parse(bytes.toString(CryptoJS.enc.Utf8));
  } catch (e) {
    return null;
  }
}

function loadDatabase() {
  if (fs.existsSync(dbPath)) {
    try {
      const encryptedData = fs.readFileSync(dbPath, 'utf8');
      const data = decrypt(encryptedData);
      if (data) {
        experiments = data.experiments || [];
        records = data.records || [];
        notes = data.notes || [];
        templates = data.templates || [];
        instruments = data.instruments || [];
      }
    } catch (e) {
      console.error('加载数据库失败:', e);
    }
  }
}

function saveDatabase() {
  if (isSaving) {
    if (!saveTimer) {
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveDatabase();
      }, SAVE_DEBOUNCE_MS);
    }
    return;
  }

  isSaving = true;
  try {
    if (pendingRecords.length > 0) {
      records.push(...pendingRecords);
      pendingRecords = [];
    }
    const data = { 
      experiments, 
      records, 
      notes, 
      templates,
      instruments,
      version: '2.0', 
      savedAt: new Date().toISOString() 
    };
    const encrypted = encrypt(data);
    const tmpPath = dbPath + '.tmp';
    fs.writeFileSync(tmpPath, encrypted, 'utf8');
    fs.renameSync(tmpPath, dbPath);
  } catch (e) {
    console.error('保存数据库失败:', e);
  } finally {
    isSaving = false;
  }
}

function debouncedSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDatabase();
  }, SAVE_DEBOUNCE_MS);
}

function calculateStatistics(filteredRecords) {
  if (filteredRecords.length === 0) return null;

  const params = ['ph', 'turbidity', 'dissolvedOxygen', 'ammoniaNitrogen'];
  const stats = {};

  params.forEach(param => {
    const values = filteredRecords
      .map(r => parseFloat(r[param]))
      .filter(v => !isNaN(v) && v > 0);
    
    if (values.length > 0) {
      const sorted = [...values].sort((a, b) => a - b);
      const sum = values.reduce((a, b) => a + b, 0);
      const mean = sum / values.length;
      const variance = values.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / values.length;
      const stdDev = Math.sqrt(variance);
      
      const q1 = sorted[Math.floor(sorted.length * 0.25)];
      const median = sorted[Math.floor(sorted.length * 0.5)];
      const q3 = sorted[Math.floor(sorted.length * 0.75)];
      
      let trend = 0;
      if (values.length >= 10) {
        const firstHalf = values.slice(0, Math.floor(values.length / 2));
        const secondHalf = values.slice(Math.floor(values.length / 2));
        const firstAvg = firstHalf.reduce((a, b) => a + b, 0) / firstHalf.length;
        const secondAvg = secondHalf.reduce((a, b) => a + b, 0) / secondHalf.length;
        trend = secondAvg - firstAvg;
      }

      stats[param] = {
        count: values.length,
        min: Math.min(...values),
        max: Math.max(...values),
        mean: mean,
        median: median,
        q1: q1,
        q3: q3,
        stdDev: stdDev,
        range: Math.max(...values) - Math.min(...values),
        trend: trend,
        trendDirection: trend > 0.001 ? 'rising' : (trend < -0.001 ? 'falling' : 'stable')
      };
    }
  });

  return stats;
}

ipcMain.handle('db-init', async (event, userDataPath) => {
  initDatabase(userDataPath);
  return { success: true };
});

ipcMain.handle('db-create-experiment', async (event, expData) => {
  const experiment = {
    id: Date.now().toString(),
    name: expData.name,
    group: expData.group || '默认组',
    description: expData.description || '',
    templateId: expData.templateId || 'default_drinking',
    instrumentIds: expData.instrumentIds || [],
    createdAt: new Date().toISOString(),
    status: 'active'
  };
  experiments.push(experiment);
  saveDatabase();
  return experiment;
});

ipcMain.handle('db-update-experiment', async (event, expId, updates) => {
  const idx = experiments.findIndex(e => e.id === expId);
  if (idx >= 0) {
    experiments[idx] = { ...experiments[idx], ...updates, updatedAt: new Date().toISOString() };
    saveDatabase();
    return experiments[idx];
  }
  return null;
});

ipcMain.handle('db-get-experiments', async () => {
  return experiments.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
});

ipcMain.handle('db-get-experiment', async (event, expId) => {
  return experiments.find(e => e.id === expId) || null;
});

ipcMain.handle('db-get-groups', async () => {
  const groups = [...new Set(experiments.map(e => e.group))];
  return groups;
});

ipcMain.handle('db-save-record', async (event, recordData) => {
  const record = {
    id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
    experimentId: recordData.experimentId,
    instrumentId: recordData.instrumentId || null,
    timestamp: new Date().toISOString(),
    ph: recordData.ph,
    turbidity: recordData.turbidity,
    dissolvedOxygen: recordData.dissolvedOxygen,
    ammoniaNitrogen: recordData.ammoniaNitrogen,
    temperature: recordData.temperature || 25,
    source: recordData.source || 'serial',
    anomaly: recordData.anomaly || false
  };
  pendingRecords.push(record);

  if (pendingRecords.length >= MAX_PENDING_RECORDS) {
    saveDatabase();
  } else {
    debouncedSave();
  }
  return record;
});

ipcMain.handle('db-save-records-batch', async (event, recordsData) => {
  const newRecords = recordsData.map(rd => ({
    id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
    experimentId: rd.experimentId,
    instrumentId: rd.instrumentId || null,
    timestamp: rd.timestamp || new Date().toISOString(),
    ph: rd.ph,
    turbidity: rd.turbidity,
    dissolvedOxygen: rd.dissolvedOxygen,
    ammoniaNitrogen: rd.ammoniaNitrogen,
    temperature: rd.temperature || 25,
    source: rd.source || 'serial',
    anomaly: rd.anomaly || false
  }));
  pendingRecords.push(...newRecords);

  if (pendingRecords.length >= MAX_PENDING_RECORDS) {
    saveDatabase();
  } else {
    debouncedSave();
  }
  return { count: newRecords.length };
});

ipcMain.handle('db-get-records', async (event, filter) => {
  const allRecords = [...records, ...pendingRecords];
  let result = [...allRecords];
  if (filter.experimentId) {
    result = result.filter(r => r.experimentId === filter.experimentId);
  }
  if (filter.instrumentId) {
    result = result.filter(r => r.instrumentId === filter.instrumentId);
  }
  if (filter.startTime) {
    result = result.filter(r => new Date(r.timestamp) >= new Date(filter.startTime));
  }
  if (filter.endTime) {
    result = result.filter(r => new Date(r.timestamp) <= new Date(filter.endTime));
  }
  return result.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
});

ipcMain.handle('db-get-statistics', async (event, filter) => {
  const allRecords = [...records, ...pendingRecords];
  let filtered = [...allRecords];
  
  if (filter.experimentId) {
    filtered = filtered.filter(r => r.experimentId === filter.experimentId);
  }
  if (filter.instrumentId) {
    filtered = filtered.filter(r => r.instrumentId === filter.instrumentId);
  }
  if (filter.startTime) {
    filtered = filtered.filter(r => new Date(r.timestamp) >= new Date(filter.startTime));
  }
  if (filter.endTime) {
    filtered = filtered.filter(r => new Date(r.timestamp) <= new Date(filter.endTime));
  }

  return {
    stats: calculateStatistics(filtered),
    recordCount: filtered.length,
    anomalyCount: filtered.filter(r => r.anomaly).length
  };
});

ipcMain.handle('db-add-note', async (event, noteData) => {
  const note = {
    id: Date.now().toString(),
    experimentId: noteData.experimentId,
    recordId: noteData.recordId || null,
    content: noteData.content,
    createdAt: new Date().toISOString()
  };
  notes.push(note);
  saveDatabase();
  return note;
});

ipcMain.handle('db-get-notes', async (event, experimentId) => {
  return notes
    .filter(n => n.experimentId === experimentId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
});

ipcMain.handle('db-delete-experiment', async (event, expId) => {
  experiments = experiments.filter(e => e.id !== expId);
  records = records.filter(r => r.experimentId !== expId);
  pendingRecords = pendingRecords.filter(r => r.experimentId !== expId);
  notes = notes.filter(n => n.experimentId !== expId);
  saveDatabase();
  return { success: true };
});

ipcMain.handle('db-force-save', async () => {
  saveDatabase();
  return { success: true };
});

ipcMain.handle('db-get-stats', async () => {
  return {
    totalRecords: records.length + pendingRecords.length,
    pendingRecords: pendingRecords.length,
    totalExperiments: experiments.length,
    totalNotes: notes.length,
    totalTemplates: templates.length,
    totalInstruments: instruments.length
  };
});

ipcMain.handle('db-get-templates', async () => {
  return templates.sort((a, b) => {
    if (a.isDefault && !b.isDefault) return -1;
    if (!a.isDefault && b.isDefault) return 1;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });
});

ipcMain.handle('db-get-template', async (event, templateId) => {
  return templates.find(t => t.id === templateId) || null;
});

ipcMain.handle('db-create-template', async (event, templateData) => {
  const template = {
    id: 'tpl_' + Date.now().toString(),
    name: templateData.name,
    description: templateData.description || '',
    isDefault: false,
    thresholds: templateData.thresholds,
    createdAt: new Date().toISOString()
  };
  templates.push(template);
  saveDatabase();
  return template;
});

ipcMain.handle('db-update-template', async (event, templateId, updates) => {
  const idx = templates.findIndex(t => t.id === templateId);
  if (idx >= 0 && !templates[idx].isDefault) {
    templates[idx] = { ...templates[idx], ...updates, updatedAt: new Date().toISOString() };
    saveDatabase();
    return templates[idx];
  }
  return null;
});

ipcMain.handle('db-delete-template', async (event, templateId) => {
  const template = templates.find(t => t.id === templateId);
  if (template && !template.isDefault) {
    templates = templates.filter(t => t.id !== templateId);
    saveDatabase();
    return { success: true };
  }
  return { success: false, error: '无法删除默认模板' };
});

ipcMain.handle('db-get-instruments', async () => {
  return instruments.sort((a, b) => {
    if (a.group < b.group) return -1;
    if (a.group > b.group) return 1;
    return a.name.localeCompare(b.name);
  });
});

ipcMain.handle('db-get-instrument', async (event, instrumentId) => {
  return instruments.find(i => i.id === instrumentId) || null;
});

ipcMain.handle('db-get-instrument-groups', async () => {
  return [...new Set(instruments.map(i => i.group))];
});

ipcMain.handle('db-create-instrument', async (event, instData) => {
  const instrument = {
    id: 'inst_' + Date.now().toString(),
    name: instData.name,
    model: instData.model || '',
    group: instData.group || '未分组',
    connectionType: instData.connectionType || 'serial',
    config: instData.config || {},
    status: 'offline',
    parameters: instData.parameters || [],
    createdAt: new Date().toISOString()
  };
  instruments.push(instrument);
  saveDatabase();
  return instrument;
});

ipcMain.handle('db-update-instrument', async (event, instId, updates) => {
  const idx = instruments.findIndex(i => i.id === instId);
  if (idx >= 0) {
    instruments[idx] = { ...instruments[idx], ...updates, updatedAt: new Date().toISOString() };
    saveDatabase();
    return instruments[idx];
  }
  return null;
});

ipcMain.handle('db-update-instrument-status', async (event, instId, status) => {
  const idx = instruments.findIndex(i => i.id === instId);
  if (idx >= 0) {
    instruments[idx].status = status;
    instruments[idx].lastStatusChange = new Date().toISOString();
    return instruments[idx];
  }
  return null;
});

ipcMain.handle('db-delete-instrument', async (event, instId) => {
  instruments = instruments.filter(i => i.id !== instId);
  saveDatabase();
  return { success: true };
});

module.exports = { initDatabase };
