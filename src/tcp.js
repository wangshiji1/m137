const { ipcMain } = require('electron');
const net = require('net');

let tcpClient = null;
let mainWindow = null;
let lastConfig = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 30;
const BASE_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;
let dataBuffer = [];
const BUFFER_LIMIT = 5000;
let isReconnecting = false;
let heartbeatTimer = null;
let lastDataTime = 0;
const HEARTBEAT_TIMEOUT = 15000;
let partialData = '';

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
  emitToRenderer('tcp-buffer-flush', { count, data: [...dataBuffer] });
  dataBuffer = [];
  return count;
}

function startHeartbeat() {
  stopHeartbeat();
  lastDataTime = Date.now();
  heartbeatTimer = setInterval(() => {
    if (Date.now() - lastDataTime > HEARTBEAT_TIMEOUT) {
      emitToRenderer('tcp-heartbeat-timeout', { lastDataTime });
      if (tcpClient) {
        tcpClient.destroy();
      }
    }
  }, 5000);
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
    emitToRenderer('tcp-reconnect-failed', { attempts: reconnectAttempts });
    isReconnecting = false;
    return;
  }

  isReconnecting = true;
  reconnectAttempts++;
  const delay = getReconnectDelay();

  emitToRenderer('tcp-reconnecting', { attempt: reconnectAttempts, delay: Math.round(delay), maxAttempts: MAX_RECONNECT_ATTEMPTS });

  reconnectTimer = setTimeout(async () => {
    try {
      await connectTcpInternal(lastConfig);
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

function connectTcpInternal(config) {
  return new Promise((resolve, reject) => {
    if (tcpClient) {
      tcpClient.destroy();
    }

    tcpClient = new net.Socket();
    tcpClient.setKeepAlive(true, 5000);
    tcpClient.setNoDelay(true);
    partialData = '';

    tcpClient.connect(config.port || 502, config.host, () => {
      reconnectAttempts = 0;
      lastConfig = config;
      startHeartbeat();
      emitToRenderer('tcp-connected');
      const flushed = flushBuffer();
      if (flushed > 0) {
        emitToRenderer('tcp-info', { message: `重连成功，已恢复 ${flushed} 条缓冲数据` });
      }
      resolve({ success: true });
    });

    tcpClient.on('data', (data) => {
      lastDataTime = Date.now();
      partialData += data.toString();

      const lines = partialData.split('\n');
      partialData = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsedData = parseTcpData(trimmed);
        if (parsedData) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            emitToRenderer('tcp-data', parsedData);
          } else {
            addToBuffer(parsedData);
          }
        }
      }
    });

    tcpClient.on('error', (error) => {
      emitToRenderer('tcp-error', error.message);
      if (!tcpClient.connecting) {
        reject(error);
      }
    });

    tcpClient.on('close', () => {
      stopHeartbeat();
      emitToRenderer('tcp-disconnected', { canReconnect: !!lastConfig });
      if (lastConfig && !isReconnecting) {
        attemptReconnect();
      }
    });

    setTimeout(() => {
      if (tcpClient.connecting) {
        tcpClient.destroy();
        reject(new Error('连接超时'));
      }
    }, 5000);
  });
}

ipcMain.handle('tcp-connect', async (event, config) => {
  try {
    lastConfig = config;
    reconnectAttempts = 0;
    await connectTcpInternal(config);
    return { success: true };
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle('tcp-disconnect', async () => {
  lastConfig = null;
  stopReconnect();
  stopHeartbeat();
  if (tcpClient) {
    tcpClient.destroy();
    tcpClient = null;
  }
  return { success: true };
});

ipcMain.handle('tcp-send', async (event, data) => {
  if (tcpClient) {
    tcpClient.write(data);
    return { success: true };
  }
  return { error: 'TCP未连接' };
});

ipcMain.handle('tcp-get-buffer', () => {
  return { count: dataBuffer.length, data: dataBuffer };
});

ipcMain.handle('tcp-cancel-reconnect', () => {
  stopReconnect();
  lastConfig = null;
  return { success: true };
});

function parseTcpData(data) {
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

module.exports = { setMainWindow };
