const { ipcMain } = require('electron');
const { SerialPort } = require('serialport');

let activePort = null;
let mainWindow = null;
let lastConfig = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 20;
const BASE_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;
let dataBuffer = [];
const BUFFER_LIMIT = 5000;
let isReconnecting = false;
let heartbeatTimer = null;
let lastDataTime = 0;
const HEARTBEAT_TIMEOUT = 30000;

function setMainWindow(win) {
  mainWindow = win;
}

function emitToRenderer(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

function addToBuffer(data) {
  dataBuffer.push({ ...data, bufferedAt: Date.now() });
  if (dataBuffer.length > BUFFER_LIMIT) {
    dataBuffer.splice(0, dataBuffer.length - BUFFER_LIMIT);
  }
}

function flushBuffer() {
  if (dataBuffer.length === 0) return 0;
  const count = dataBuffer.length;
  emitToRenderer('serial-buffer-flush', { count, data: [...dataBuffer] });
  dataBuffer = [];
  return count;
}

function startHeartbeat() {
  stopHeartbeat();
  lastDataTime = Date.now();
  heartbeatTimer = setInterval(() => {
    if (Date.now() - lastDataTime > HEARTBEAT_TIMEOUT) {
      emitToRenderer('serial-heartbeat-timeout', { lastDataTime });
      if (activePort && activePort.isOpen) {
        activePort.close();
      }
    }
  }, 10000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function getReconnectDelay() {
  const delay = Math.min(BASE_RECONNECT_DELAY * Math.pow(1.5, reconnectAttempts), MAX_RECONNECT_DELAY);
  return delay + Math.random() * 1000;
}

function attemptReconnect() {
  if (isReconnecting || !lastConfig) return;
  if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    emitToRenderer('serial-reconnect-failed', { attempts: reconnectAttempts });
    isReconnecting = false;
    return;
  }

  isReconnecting = true;
  reconnectAttempts++;
  const delay = getReconnectDelay();

  emitToRenderer('serial-reconnecting', { attempt: reconnectAttempts, delay: Math.round(delay), maxAttempts: MAX_RECONNECT_ATTEMPTS });

  reconnectTimer = setTimeout(async () => {
    try {
      await connectSerialInternal(lastConfig);
      isReconnecting = false;
    } catch (e) {
      isReconnecting = false;
      attemptReconnect();
    }
  }, delay);
}

function stopReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  isReconnecting = false;
}

async function connectSerialInternal(config) {
  if (activePort) {
    try { await activePort.close(); } catch (e) {}
  }

  activePort = new SerialPort({
    path: config.path,
    baudRate: config.baudRate || 9600,
    dataBits: config.dataBits || 8,
    stopBits: config.stopBits || 1,
    parity: config.parity || 'none'
  });

  return new Promise((resolve, reject) => {
    activePort.on('open', () => {
      reconnectAttempts = 0;
      lastConfig = config;
      startHeartbeat();
      emitToRenderer('serial-connected');
      const flushed = flushBuffer();
      if (flushed > 0) {
        emitToRenderer('serial-info', { message: `重连成功，已恢复 ${flushed} 条缓冲数据` });
      }
      resolve();
    });

    activePort.on('data', (data) => {
      lastDataTime = Date.now();
      const parsedData = parseSerialData(data.toString());
      if (parsedData) {
        if (mainWindow && !mainWindow.isDestroyed()) {
          emitToRenderer('serial-data', parsedData);
        } else {
          addToBuffer(parsedData);
        }
      }
    });

    activePort.on('error', (error) => {
      emitToRenderer('serial-error', error.message);
      if (!activePort.isOpen) {
        reject(error);
      }
    });

    activePort.on('close', () => {
      stopHeartbeat();
      emitToRenderer('serial-disconnected', { canReconnect: !!lastConfig });
      if (lastConfig && !isReconnecting) {
        attemptReconnect();
      }
    });

    setTimeout(() => {
      if (!activePort.isOpen) {
        reject(new Error('连接超时'));
      }
    }, 5000);
  });
}

ipcMain.handle('serial-list-ports', async () => {
  try {
    const ports = await SerialPort.list();
    return ports.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer,
      serialNumber: p.serialNumber,
      vendorId: p.vendorId,
      productId: p.productId
    }));
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle('serial-connect', async (event, config) => {
  try {
    lastConfig = config;
    reconnectAttempts = 0;
    await connectSerialInternal(config);
    return { success: true };
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle('serial-disconnect', async () => {
  lastConfig = null;
  stopReconnect();
  stopHeartbeat();
  if (activePort) {
    try {
      await activePort.close();
    } catch (e) {}
    activePort = null;
  }
  return { success: true };
});

ipcMain.handle('serial-send', async (event, command) => {
  if (activePort && activePort.isOpen) {
    activePort.write(command + '\r\n');
    return { success: true };
  }
  return { error: '串口未连接' };
});

function parseSerialData(data) {
  const patterns = [
    /PH:([\d.]+).*?浊度:([\d.]+).*?溶解氧:([\d.]+).*?氨氮:([\d.]+)/i,
    /PH\s*[:=]\s*([\d.]+).*?Turbidity\s*[:=]\s*([\d.]+).*?DO\s*[:=]\s*([\d.]+).*?NH3N\s*[:=]\s*([\d.]+)/i,
    /([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/
  ];

  for (const pattern of patterns) {
    const match = data.match(pattern);
    if (match) {
      return {
        ph: parseFloat(match[1]) || 0,
        turbidity: parseFloat(match[2]) || 0,
        dissolvedOxygen: parseFloat(match[3]) || 0,
        ammoniaNitrogen: parseFloat(match[4]) || 0,
        raw: data
      };
    }
  }
  return null;
}

function simulateData() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    const data = {
      ph: (6.5 + Math.random() * 2).toFixed(2),
      turbidity: (5 + Math.random() * 20).toFixed(2),
      dissolvedOxygen: (5 + Math.random() * 5).toFixed(2),
      ammoniaNitrogen: (0.1 + Math.random() * 2).toFixed(3),
      raw: 'SIMULATED_DATA'
    };
    emitToRenderer('serial-data', data);
  }
}

let simulateInterval = null;
ipcMain.handle('serial-start-simulate', async (event, interval) => {
  if (!simulateInterval) {
    const ms = interval || 2000;
    simulateInterval = setInterval(simulateData, ms);
  }
  return { success: true };
});

ipcMain.handle('serial-stop-simulate', () => {
  if (simulateInterval) {
    clearInterval(simulateInterval);
    simulateInterval = null;
  }
  return { success: true };
});

ipcMain.handle('serial-get-buffer', () => {
  return { count: dataBuffer.length, data: dataBuffer };
});

ipcMain.handle('serial-cancel-reconnect', () => {
  stopReconnect();
  lastConfig = null;
  return { success: true };
});

module.exports = { setMainWindow };
