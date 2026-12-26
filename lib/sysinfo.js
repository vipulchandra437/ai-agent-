import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MB = 1024 * 1024;
const GB = 1024 * MB;
const fmtGB = (b) => `${(b / GB).toFixed(1)} GB`;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);

function fmtUptime(sec) {
  const s = Math.round(sec);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

const REPORT_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object { @{ name = $_.DeviceID; size = [double]$_.Size; free = [double]$_.FreeSpace } })
$bat = Get-CimInstance Win32_Battery | Select-Object -First 1
$batPct = $null
if ($bat) { $batPct = $bat.EstimatedChargeRemaining }
$procs = @(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 8 | ForEach-Object { @{ name = $_.ProcessName; id = $_.Id; mb = [math]::Round($_.WorkingSet64 / 1MB) } })
$startup = @(Get-CimInstance Win32_StartupCommand | Select-Object -First 15 | ForEach-Object { $_.Name })
[pscustomobject]@{ cpu = $cpu; disks = $disks; battery = $batPct; procs = $procs; startup = $startup } | ConvertTo-Json -Depth 5 -Compress
`.trim();

// Deletes files in %TEMP% not modified for 2 days; files in use are skipped silently.
const CLEAN_PS = `
$ErrorActionPreference = 'SilentlyContinue'
$cutoff = (Get-Date).AddDays(-2)
$files = @(Get-ChildItem -LiteralPath $env:TEMP -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -lt $cutoff })
$bytes = ($files | Measure-Object -Property Length -Sum).Sum
$deleted = 0
foreach ($f in $files) {
  try { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop; $deleted++ } catch {}
}
[pscustomobject]@{ deleted = $deleted; mb = [math]::Round([double]$bytes / 1MB, 1) } | ConvertTo-Json -Compress
`.trim();

const MIN_PID = 8; // never touch Idle/System/registry hives

function normalizePid(raw) {
  const pid = Number(raw?.pid ?? raw);
  if (!Number.isInteger(pid) || pid < MIN_PID) throw new Error(`pid must be a whole number >= ${MIN_PID}`);
  if (pid === process.pid) throw new Error('Refusing to stop my own process');
  return pid;
}

export function createSysinfo({ exec = execFileAsync, platform = process.platform, timeout = 30_000 } = {}) {
  const runPs = async (script) => {
    const { stdout = '' } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout,
      maxBuffer: 2_000_000,
      windowsHide: true,
    });
    const text = String(stdout).replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error('PowerShell returned no data');
    return JSON.parse(text);
  };

  async function report() {
    const lines = [`System report — ${os.hostname()}`];
    const cpus = os.cpus();
    const total = os.totalmem();
    const free = os.freemem();
    const used = total - free;
    lines.push(`- OS: ${os.type()} ${os.release()} (${os.arch()}), up ${fmtUptime(os.uptime())}`);
    if (cpus.length) lines.push(`- CPU: ${cpus[0].model.trim()} (${cpus.length} cores)`);
    lines.push(`- RAM: ${fmtGB(used)} used of ${fmtGB(total)} (${pct(used, total)}%), ${fmtGB(free)} free`);

    if (platform === 'win32') {
      try {
        const data = await runPs(REPORT_PS);
        if (Number.isFinite(Number(data.cpu))) lines.push(`- CPU load: ${Math.round(Number(data.cpu))}%`);
        for (const d of asArray(data.disks)) {
          if (!d?.name || !d.size) continue;
          const usedBytes = d.size - d.free;
          lines.push(`- Disk ${d.name}: ${fmtGB(d.free)} free of ${fmtGB(d.size)} (${pct(usedBytes, d.size)}% used)`);
        }
        if (data.battery !== null && data.battery !== undefined) lines.push(`- Battery: ${data.battery}%`);
        const procs = asArray(data.procs).filter((p) => p?.id);
        if (procs.length) {
          lines.push(`- Top memory processes: ${procs.map((p) => `${p.name} (pid ${p.id}) ${p.mb} MB`).join(', ')}`);
        }
        const startup = asArray(data.startup).filter(Boolean);
        if (startup.length) lines.push(`- Startup apps (${startup.length}): ${startup.join(', ')}`);
      } catch (err) {
        lines.push(`- Windows details unavailable: ${err.message}`);
      }
    } else {
      lines.push(`- Platform ${platform} report (CPU/RAM via os module)`);
      if (typeof os.loadavg === 'function' && os.loadavg()[0] > 0) {
        lines.push(`- Load average: ${os.loadavg().map((n) => n.toFixed(2)).join(', ')}`);
      }
      lines.push(`- Total mem: ${fmtGB(os.totalmem())} used: ${fmtGB(os.totalmem() - os.freemem())} free: ${fmtGB(os.freemem())}`);
    }
    return lines.join('\n');
  }

  async function killProcess(raw) {
    const pid = normalizePid(raw);
    if (platform !== 'win32') {
      try {
        process.kill(pid);
      } catch (err) {
        throw new Error(err.code === 'ESRCH' ? `Process not found (pid ${pid})` : err.message);
      }
      return `Stopped process ${pid}.`;
    }
    const script = `
$ErrorActionPreference = 'Stop'
try {
  $p = Get-Process -Id ${pid} -ErrorAction Stop
  $name = $p.ProcessName
  Stop-Process -Id ${pid} -Force -ErrorAction Stop
  [pscustomobject]@{ ok = $true; name = $name } | ConvertTo-Json -Compress
} catch {
  [pscustomobject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}`;
    const res = await runPs(script);
    if (!res.ok) throw new Error(res.error || `Could not stop process ${pid}`);
    return `Stopped ${res.name} (pid ${pid}).`;
  }

  async function cleanTemp() {
    if (platform !== 'win32') throw new Error('Temp cleanup is only supported on Windows');
    const res = await runPs(CLEAN_PS);
    const deleted = Number(res.deleted) || 0;
    const mb = Number(res.mb) || 0;
    return deleted
      ? `Temp clean ho gaya: ${deleted} files hataye (~${mb} MB). Baaki files abhi use mein hain.`
      : 'Temp mein 2 din se purani koi file nahi mili — kuch delete nahi kiya.';
  }

  return { report, killProcess, cleanTemp, normalizePid };
}