const { ipcMain, dialog, BrowserWindow } = require('electron');
const ExcelJS = require('exceljs');
const fs = require('fs');
const path = require('path');

ipcMain.handle('export-excel', async (event, data) => {
  try {
    const { filePath, canceled } = await dialog.showSaveDialog({
      title: '导出Excel报告',
      defaultPath: `水质检测报告_${new Date().toISOString().slice(0, 10)}.xlsx`,
      filters: [{ name: 'Excel文件', extensions: ['xlsx'] }]
    });

    if (canceled || !filePath) return { canceled: true };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = '水质检测实验室系统';
    workbook.created = new Date();

    const worksheet = workbook.addWorksheet('检测数据', {
      properties: { defaultColWidth: 15 }
    });

    worksheet.columns = [
      { header: '序号', key: 'index', width: 8 },
      { header: '时间', key: 'time', width: 22 },
      { header: 'PH值', key: 'ph', width: 10 },
      { header: '浊度(NTU)', key: 'turbidity', width: 12 },
      { header: '溶解氧(mg/L)', key: 'do', width: 14 },
      { header: '氨氮(mg/L)', key: 'nh3n', width: 14 },
      { header: '温度(\u2103)', key: 'temp', width: 10 },
      { header: '状态', key: 'status', width: 10 }
    ];

    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, size: 11, name: 'Microsoft YaHei' };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E3C72' }
    };
    headerRow.font = { bold: true, size: 11, name: 'Microsoft YaHei', color: { argb: 'FFFFFFFF' } };
    headerRow.alignment = { horizontal: 'center', vertical: 'middle' };
    headerRow.height = 30;

    data.records.forEach((record, index) => {
      const isAnomaly = record.anomaly;
      const row = worksheet.addRow({
        index: index + 1,
        time: new Date(record.timestamp).toLocaleString('zh-CN'),
        ph: parseFloat(record.ph).toFixed(2),
        turbidity: parseFloat(record.turbidity).toFixed(2),
        do: parseFloat(record.dissolvedOxygen).toFixed(2),
        nh3n: parseFloat(record.ammoniaNitrogen).toFixed(3),
        temp: record.temperature || 25,
        status: isAnomaly ? '异常' : '正常'
      });
      row.font = { size: 10, name: 'Microsoft YaHei' };
      if (isAnomaly) {
        row.eachCell((cell) => {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFFFEBEE' }
          };
        });
        row.getCell('status').font = { size: 10, name: 'Microsoft YaHei', color: { argb: 'FFF44336' }, bold: true };
      }
    });

    const summarySheet = workbook.addWorksheet('数据汇总', {
      properties: { defaultColWidth: 15 }
    });
    const summaryFont = { name: 'Microsoft YaHei', size: 11 };

    const infoData = [
      ['实验名称', data.experiment?.name || ''],
      ['实验分组', data.experiment?.group || ''],
      ['检测时间范围', data.records.length > 0
        ? `${new Date(data.records[0].timestamp).toLocaleString('zh-CN')} 至 ${new Date(data.records[data.records.length - 1].timestamp).toLocaleString('zh-CN')}`
        : ''],
      ['数据条数', data.records.length],
      ['报告生成时间', new Date().toLocaleString('zh-CN')]
    ];
    infoData.forEach(row => {
      const r = summarySheet.addRow(row);
      r.font = summaryFont;
      r.getCell(1).font = { ...summaryFont, bold: true };
    });

    summarySheet.addRow([]);
    
    const summaryHeader = summarySheet.addRow(['参数', '单位', '平均值', '最大值', '最小值', '标准差']);
    summaryHeader.font = { ...summaryFont, bold: true };
    summaryHeader.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1E3C72' }
    };
    summaryHeader.font = { ...summaryFont, bold: true, color: { argb: 'FFFFFFFF' } };

    const params = [
      { key: 'ph', name: 'PH值', unit: 'pH' },
      { key: 'turbidity', name: '浊度', unit: 'NTU' },
      { key: 'dissolvedOxygen', name: '溶解氧', unit: 'mg/L' },
      { key: 'ammoniaNitrogen', name: '氨氮', unit: 'mg/L' }
    ];
    
    params.forEach((param) => {
      const values = data.records.map(r => parseFloat(r[param.key])).filter(v => !isNaN(v));
      if (values.length > 0) {
        const avg = values.reduce((a, b) => a + b, 0) / values.length;
        const max = Math.max(...values);
        const min = Math.min(...values);
        const variance = values.reduce((sum, v) => sum + Math.pow(v - avg, 2), 0) / values.length;
        const stdDev = Math.sqrt(variance);
        const row = summarySheet.addRow([
          param.name,
          param.unit,
          parseFloat(avg.toFixed(3)),
          parseFloat(max.toFixed(3)),
          parseFloat(min.toFixed(3)),
          parseFloat(stdDev.toFixed(4))
        ]);
        row.font = summaryFont;
      }
    });

    await workbook.xlsx.writeFile(filePath);
    return { success: true, path: filePath };
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle('export-pdf', async (event, data) => {
  try {
    const { filePath, canceled } = await dialog.showSaveDialog({
      title: '导出PDF报告',
      defaultPath: `水质检测报告_${new Date().toISOString().slice(0, 10)}.pdf`,
      filters: [{ name: 'PDF文件', extensions: ['pdf'] }]
    });

    if (canceled || !filePath) return { canceled: true };

    const params = [
      { key: 'ph', name: 'PH值', unit: 'pH' },
      { key: 'turbidity', name: '浊度', unit: 'NTU' },
      { key: 'dissolvedOxygen', name: '溶解氧', unit: 'mg/L' },
      { key: 'ammoniaNitrogen', name: '氨氮', unit: 'mg/L' }
    ];

    let summaryRows = '';
    params.forEach(param => {
      const values = data.records.map(r => parseFloat(r[param.key])).filter(v => !isNaN(v));
      if (values.length > 0) {
        const avg = (values.reduce((a, b) => a + b, 0) / values.length).toFixed(3);
        const max = Math.max(...values).toFixed(3);
        const min = Math.min(...values).toFixed(3);
        summaryRows += `<tr>
          <td>${param.name}</td>
          <td>${param.unit}</td>
          <td>${avg}</td>
          <td>${max}</td>
          <td>${min}</td>
        </tr>`;
      }
    });

    let dataRows = '';
    const displayRecords = data.records.length > 200 ? data.records.slice(-200) : data.records;
    displayRecords.forEach((record, index) => {
      const anomalyStyle = record.anomaly ? 'style="background:#ffebee;"' : '';
      dataRows += `<tr ${anomalyStyle}>
        <td>${index + 1}</td>
        <td>${new Date(record.timestamp).toLocaleString('zh-CN')}</td>
        <td>${record.ph}</td>
        <td>${record.turbidity}</td>
        <td>${record.dissolvedOxygen}</td>
        <td>${record.ammoniaNitrogen}</td>
        <td>${record.anomaly ? '异常' : '正常'}</td>
      </tr>`;
    });

    const htmlContent = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: 'Microsoft YaHei', 'SimSun', 'Segoe UI', sans-serif;
    color: #333;
    padding: 40px;
    font-size: 12px;
    line-height: 1.6;
  }
  .header {
    text-align: center;
    margin-bottom: 30px;
    border-bottom: 3px solid #1e3c72;
    padding-bottom: 20px;
  }
  .header h1 {
    font-size: 24px;
    color: #1e3c72;
    margin-bottom: 8px;
  }
  .header .subtitle {
    color: #666;
    font-size: 14px;
  }
  .info-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px 20px;
    margin-bottom: 25px;
    background: #f5f7fa;
    padding: 15px;
    border-radius: 6px;
  }
  .info-item {
    display: flex;
    gap: 8px;
  }
  .info-label {
    font-weight: bold;
    color: #1e3c72;
    min-width: 80px;
  }
  .section-title {
    font-size: 16px;
    color: #1e3c72;
    border-left: 4px solid #1e3c72;
    padding-left: 10px;
    margin: 25px 0 15px 0;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 20px;
    font-size: 11px;
  }
  th, td {
    border: 1px solid #ddd;
    padding: 8px 10px;
    text-align: center;
  }
  th {
    background: #1e3c72;
    color: white;
    font-weight: 600;
    font-size: 12px;
  }
  tr:nth-child(even) {
    background: #f8f9fa;
  }
  .footer {
    margin-top: 30px;
    padding-top: 15px;
    border-top: 1px solid #ddd;
    color: #888;
    font-size: 10px;
    display: flex;
    justify-content: space-between;
  }
  @media print {
    body { padding: 20px; }
    .section-title { page-break-after: avoid; }
    table { page-break-inside: auto; }
    tr { page-break-inside: avoid; }
  }
</style>
</head>
<body>
  <div class="header">
    <h1>水质检测报告</h1>
    <div class="subtitle">Water Quality Inspection Report</div>
  </div>

  <div class="info-grid">
    <div class="info-item"><span class="info-label">实验名称:</span><span>${data.experiment?.name || '-'}</span></div>
    <div class="info-item"><span class="info-label">实验分组:</span><span>${data.experiment?.group || '-'}</span></div>
    <div class="info-item"><span class="info-label">数据条数:</span><span>${data.records.length}</span></div>
    <div class="info-item"><span class="info-label">报告时间:</span><span>${new Date().toLocaleString('zh-CN')}</span></div>
  </div>

  <div class="section-title">数据汇总统计</div>
  <table>
    <thead>
      <tr><th>参数</th><th>单位</th><th>平均值</th><th>最大值</th><th>最小值</th></tr>
    </thead>
    <tbody>${summaryRows}</tbody>
  </table>

  <div class="section-title">检测数据明细</div>
  <table>
    <thead>
      <tr><th>序号</th><th>时间</th><th>PH</th><th>浊度(NTU)</th><th>溶解氧(mg/L)</th><th>氨氮(mg/L)</th><th>状态</th></tr>
    </thead>
    <tbody>${dataRows}</tbody>
  </table>

  <div class="footer">
    <span>本报告由水质检测实验室系统自动生成</span>
    <span>数据已经AES加密存储，确保数据安全</span>
  </div>
</body>
</html>`;

    const pdfWin = new BrowserWindow({
      width: 800,
      height: 1100,
      show: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true
      }
    });

    await pdfWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(htmlContent)}`);

    await new Promise(resolve => setTimeout(resolve, 1000));

    const pdfData = await pdfWin.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: {
        top: 20,
        bottom: 20,
        left: 20,
        right: 20
      }
    });

    pdfWin.close();
    fs.writeFileSync(filePath, pdfData);
    return { success: true, path: filePath };
  } catch (error) {
    return { error: error.message };
  }
});

module.exports = {};
