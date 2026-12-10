import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../services/api';
import { useToast } from '../contexts/ToastContext';

const VENDOR_TABS = [
  { id: 'cisco', label: 'Cisco ASA' },
  { id: 'fortigate', label: 'FortiGate' },
  { id: 'linux', label: 'Linux UFW / Fail2Ban' },
  { id: 'pfsense', label: 'pfSense / Suricata' },
];

function classifyIncident(inc, matchingEvents) {
  const tactics = (inc.mitre_tactics || []).join(' ').toUpperCase();
  const typeStr = (inc.incident_type || inc.summary || '').toLowerCase();
  const src = (inc.source_ip || '').toLowerCase();
  const eventTypes = matchingEvents.map((e) => (e.event_type || '').toLowerCase()).join(' ');

  if (inc.is_distributed || typeStr.includes('distributed') || src.includes('distributed')) {
    return {
      key: 'distributed',
      title: 'Distributed Fan-In Attack',
      d3fend: ['Inbound Traffic Filtering', 'Connection Rate Limiting', 'Geo-IP Edge Blocking'],
      phaseSteps: [
        { phase: '01. TRIAGE', text: 'Confirm coordinated multi-source traffic against the shared destination service.' },
        { phase: '02. CONTAIN', text: 'Apply edge ACL / rate-limit rules across all distinct attacking source IPs.' },
        { phase: '03. HARDEN', text: 'Enable SYN cookies, WAF bot-mitigation, and upstream BGP/CDN scrubbing.' },
        { phase: '04. VERIFY', text: 'Confirm destination socket queue and error rate return to baseline.' },
      ],
    };
  }

  if (inc.is_port_scan || typeStr.includes('port scan') || tactics.includes('T1046') || tactics.includes('DISCOVERY')) {
    return {
      key: 'port_scan',
      title: 'Port Scan & Service Discovery',
      d3fend: ['Network Traffic Filtering', 'Port Knocking / Segmentation', 'Decoy / Honeypot Sinkhole'],
      phaseSteps: [
        { phase: '01. TRIAGE', text: 'Review probed destination ports and verify no unintended services responded.' },
        { phase: '02. CONTAIN', text: 'Shun or block the scanning source IP at the perimeter firewall.' },
        { phase: '03. HARDEN', text: 'Restrict management ports (22, 445, 3389) to VPN / bastion subnets only.' },
        { phase: '04. VERIFY', text: 'Re-check perimeter telemetry to ensure zero follow-on exploit attempts.' },
      ],
    };
  }

  if (src === 'local host' || eventTypes.includes('sudo') || tactics.includes('PRIVILEGE')) {
    return {
      key: 'privesc',
      title: 'Host Privilege Escalation / Sudo',
      d3fend: ['Local Account Permissions', 'Session Termination', 'Process Execution Control'],
      phaseSteps: [
        { phase: '01. TRIAGE', text: 'Verify whether the elevated command was executed during an authorized maintenance window.' },
        { phase: '02. CONTAIN', text: 'Revoke active SSH/TTY sessions and rotate compromised local credentials.' },
        { phase: '03. HARDEN', text: 'Enforce least-privilege sudoers policies and require MFA on privileged shells.' },
        { phase: '04. VERIFY', text: 'Audit SHA-256 Merkle chain for any tampering in host auth logs.' },
      ],
    };
  }

  if (tactics.includes('T1110') || eventTypes.includes('ssh') || eventTypes.includes('auth')) {
    return {
      key: 'brute_force',
      title: 'SSH / Authentication Brute Force',
      d3fend: ['Account Locking', 'Authentication Cache Invalidation', 'Inbound Traffic Filtering'],
      phaseSteps: [
        { phase: '01. TRIAGE', text: 'Check whether any Accepted login followed the burst of authentication failures.' },
        { phase: '02. CONTAIN', text: 'Block offending IP via firewall / Fail2Ban and lock targeted user accounts.' },
        { phase: '03. HARDEN', text: 'Disable SSH password auth in favor of Ed25519 keys and hardware-backed MFA.' },
        { phase: '04. VERIFY', text: 'Confirm failed login rate drops to zero in Log Explorer.' },
      ],
    };
  }

  return {
    key: 'anomaly',
    title: 'Anomalous Perimeter Activity',
    d3fend: ['Inbound Traffic Filtering', 'Protocol Anomaly Inspection', 'Credential Rotation'],
    phaseSteps: [
      { phase: '01. TRIAGE', text: 'Inspect XAI feature attribution to identify the anomalous dimension (frequency, off-hours, deny spike).' },
      { phase: '02. CONTAIN', text: 'Apply temporary perimeter block or rate limit on the offending source IP.' },
      { phase: '03. HARDEN', text: 'Tighten firewall egress/ingress policy and tune Rule Studio thresholds.' },
      { phase: '04. VERIFY', text: 'Confirm threat score normalizes below 35.0 on subsequent events.' },
    ],
  };
}

function buildVendorCommands(vendor, sourceIp, distinctSources = [], port = '22') {
  const ips = distinctSources.length > 0 ? distinctSources.slice(0, 5) : [sourceIp && sourceIp !== 'Local Host' ? sourceIp : '203.0.113.45'];
  const primaryIp = ips[0];

  if (vendor === 'cisco') {
    return [
      `! Block offending source(s) on Cisco ASA`,
      ...ips.map((ip) => `shun ${ip}`),
      `configure terminal`,
      ...ips.map((ip) => `access-list outside_access_in line 1 extended deny ip host ${ip} any log`),
      `write memory`,
    ].join('\n');
  }

  if (vendor === 'fortigate') {
    return [
      `# Quarantine & block source(s) on FortiGate`,
      ...ips.map((ip) => `diagnose user quarantine add src4 ${ip} 3600 admin`),
      `config firewall address`,
      `  edit "SOC_Block_${primaryIp}"`,
      `    set subnet ${primaryIp} 255.255.255.255`,
      `  next`,
      `end`,
    ].join('\n');
  }

  if (vendor === 'linux') {
    return [
      `# Immediate host containment (UFW + Fail2Ban)`,
      ...ips.map((ip) => `sudo ufw insert 1 deny from ${ip} to any port ${port}`),
      `sudo fail2ban-client set sshd banip ${primaryIp}`,
      `# Verify active rules`,
      `sudo ufw status numbered`,
    ].join('\n');
  }

  return [
    `# pfSense / Suricata IPS block rule`,
    ...ips.map((ip) => `pfctl -t soc_blocklist -T add ${ip}`),
    `# Suricata drop rule snippet (local.rules)`,
    `drop tcp ${primaryIp} any -> $HOME_NET ${port} (msg:"LOG_AI SOC Containment Block"; sid:9900001; rev:1;)`,
  ].join('\n');
}

function getSeverityStyle(score, status) {
  if (status === 'Resolved') {
    return {
      label: 'RESOLVED',
      badge: 'bg-[var(--color-severity-low-bg)] text-[var(--color-severity-low)] border-[var(--color-severity-low-border)]',
    };
  }
  if (score >= 90) {
    return {
      label: 'CRITICAL',
      badge: 'bg-[var(--color-severity-critical-bg)] text-[var(--color-severity-critical)] border-[var(--color-severity-critical-border)]',
    };
  }
  if (score >= 70) {
    return {
      label: 'HIGH',
      badge: 'bg-[var(--color-severity-high-bg)] text-[var(--color-severity-high)] border-[var(--color-severity-high-border)]',
    };
  }
  if (score >= 35) {
    return {
      label: 'MEDIUM',
      badge: 'bg-[var(--color-severity-medium-bg)] text-[var(--color-severity-medium)] border-[var(--color-severity-medium-border)]',
    };
  }
  return {
    label: 'LOW',
    badge: 'bg-[var(--color-severity-low-bg)] text-[var(--color-severity-low)] border-[var(--color-severity-low-border)]',
  };
}

export function SolutionsPage() {
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [incidents, setIncidents] = useState([]);
  const [recentEvents, setRecentEvents] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [queueFilter, setQueueFilter] = useState('ALL');
  const [selectedId, setSelectedId] = useState(null);
  const [selectedVendor, setSelectedVendor] = useState('cisco');
  const [checkedSteps, setCheckedSteps] = useState({});
  const [isResolving, setIsResolving] = useState(false);

  const [copilotReply, setCopilotReply] = useState(null);
  const [isAskingCopilot, setIsAskingCopilot] = useState(false);

  const fetchData = useCallback(async () => {
    setIsLoading(true);
    try {
      const [incRes, evtRes] = await Promise.all([
        api.getIncidents(25).catch(() => null),
        api.getRecentEvents(60).catch(() => null),
      ]);
      if (!incRes && !evtRes) {
        setLoadError('Unable to load incidents and telemetry events.');
      } else {
        setLoadError('');
      }
      const incList = incRes?.incidents || [];
      setIncidents(incList);
      setRecentEvents(evtRes?.events || []);
      if (incList.length > 0) {
        setSelectedId((prev) => (prev && incList.some((i) => i.incident_id === prev) ? prev : incList[0].incident_id));
      }
    } catch (err) {
      setLoadError(err.message || 'Failed to load remediation queue.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const filteredIncidents = useMemo(() => {
    return incidents.filter((inc) => {
      const score = Number(inc.threat_score ?? 0);
      if (queueFilter === 'CRITICAL') return score >= 90 && inc.status !== 'Resolved';
      if (queueFilter === 'HIGH') return score >= 70 && inc.status !== 'Resolved';
      if (queueFilter === 'DISTRIBUTED') return Boolean(inc.is_distributed || inc.distinct_source_count > 1);
      if (queueFilter === 'RESOLVED') return inc.status === 'Resolved';
      return true;
    });
  }, [incidents, queueFilter]);

  const activeIncident = useMemo(() => {
    return (
      filteredIncidents.find((i) => i.incident_id === selectedId) ||
      filteredIncidents[0] ||
      incidents[0] ||
      null
    );
  }, [filteredIncidents, incidents, selectedId]);

  const matchingEvents = useMemo(() => {
    if (!activeIncident) return [];
    const srcSet = new Set([activeIncident.source_ip, ...(activeIncident.distinct_sources || [])]);
    return recentEvents.filter((e) => srcSet.has(e.source_ip) || (activeIncident.source_ip === 'Local Host' && !e.source_ip));
  }, [activeIncident, recentEvents]);

  const playbook = useMemo(() => {
    if (!activeIncident) return null;
    return classifyIncident(activeIncident, matchingEvents);
  }, [activeIncident, matchingEvents]);

  const backendSteps = useMemo(() => {
    const seen = new Set();
    const out = [];
    for (const evt of matchingEvents) {
      for (const step of evt.remediation_steps || []) {
        if (step && !seen.has(step)) {
          seen.add(step);
          out.push(step);
        }
      }
    }
    return out.slice(0, 4);
  }, [matchingEvents]);

  const topEvent = matchingEvents[0] || null;

  const vendorCommandText = useMemo(() => {
    if (!activeIncident) return '';
    return buildVendorCommands(
      selectedVendor,
      activeIncident.source_ip,
      activeIncident.distinct_sources || [],
      topEvent?.destination_port || '22'
    );
  }, [activeIncident, selectedVendor, topEvent]);

  const toggleStep = (stepKey) => {
    setCheckedSteps((prev) => ({
      ...prev,
      [stepKey]: !prev[stepKey],
    }));
  };

  const handleResolveIncident = async () => {
    if (!activeIncident) return;
    setIsResolving(true);
    try {
      await api.updateIncidentStatus(activeIncident.incident_id, 'Resolved');
      setIncidents((prev) =>
        prev.map((i) => (i.incident_id === activeIncident.incident_id ? { ...i, status: 'Resolved' } : i))
      );
      showToast({
        variant: 'success',
        title: 'Incident Resolved',
        message: `${activeIncident.incident_id.slice(0, 12)} marked as Resolved.`,
      });
    } catch (err) {
      showToast({
        variant: 'error',
        title: 'Update Failed',
        message: err.message || 'Could not update incident status.',
      });
    } finally {
      setIsResolving(false);
    }
  };

  const handleCopyCommand = () => {
    if (!vendorCommandText) return;
    navigator.clipboard?.writeText(vendorCommandText);
    showToast({
      variant: 'success',
      title: 'Commands Copied',
      message: `${VENDOR_TABS.find((v) => v.id === selectedVendor)?.label || 'Vendor'} fix copied to clipboard.`,
    });
  };

  const handleAskCopilot = async () => {
    if (!activeIncident) return;
    setIsAskingCopilot(true);
    setCopilotReply(null);
    try {
      const prompt = `Provide concise, step-by-step remediation and verification commands for incident ${activeIncident.incident_id} involving source "${activeIncident.source_ip}" (threat score ${Number(activeIncident.threat_score ?? 0).toFixed(1)}, tactics: ${(activeIncident.mitre_tactics || []).join(', ') || 'General Anomaly'}).`;
      const res = await api.askCopilot(prompt, true);
      setCopilotReply(res.answer || 'No remediation guidance returned.');
    } catch (err) {
      setCopilotReply(`Copilot error: ${err.message}`);
    } finally {
      setIsAskingCopilot(false);
    }
  };

  const handleExportBrief = () => {
    if (!activeIncident || !playbook) return;
    const md = [
      `# LOG // AI Remediation Brief — ${activeIncident.incident_id}`,
      ``,
      `- **Category:** ${playbook.title}`,
      `- **Source / Target:** ${activeIncident.source_ip}`,
      `- **Threat Score:** ${Number(activeIncident.threat_score ?? 0).toFixed(1)}`,
      `- **Status:** ${activeIncident.status || 'Active'}`,
      `- **MITRE Tactics:** ${(activeIncident.mitre_tactics || []).join(', ') || 'N/A'}`,
      `- **D3FEND Controls:** ${playbook.d3fend.join(', ')}`,
      ``,
      `## XAI Root-Cause Reasoning`,
      `${topEvent?.xai_explanation || topEvent?.explanation || 'Correlated incident triggered by anomalous event frequency and severity thresholds.'}`,
      ``,
      `## Guided 4-Step Playbook`,
      ...playbook.phaseSteps.map((s) => `- [ ] **${s.phase}**: ${s.text}`),
      ``,
      `## Engine Remediation Recommendations`,
      ...(backendSteps.length > 0 ? backendSteps.map((s) => `- ${s}`) : ['- Continue baseline monitoring.']),
      ``,
      `## Containment Commands (${selectedVendor.toUpperCase()})`,
      '```bash',
      vendorCommandText,
      '```',
    ].join('\n');

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `remediation_brief_${activeIncident.incident_id.slice(0, 12)}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast({ variant: 'success', title: 'Brief Exported', message: 'Markdown remediation brief downloaded.' });
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-300">
      {/* Header */}
      <header className="flex flex-col lg:flex-row justify-between items-start lg:items-center gap-4 border-b border-border-muted pb-4">
        <div>
          <div className="soc-tag mb-2">
            <span className="w-2 h-2 rounded-sm bg-primary animate-pulse" />
            <span className="font-mono text-[11px] font-bold uppercase tracking-widest text-primary">
              GUIDED INCIDENT RECTIFICATION
            </span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-text-primary tracking-tight">
            Threat Solutions &amp; <span className="text-primary">Remediation Studio</span>
          </h1>
          <p className="text-xs sm:text-sm text-text-muted mt-1 font-sans">
            Actionable playbooks, MITRE D3FEND countermeasures, XAI root-cause proof, and copy-ready firewall commands for detected log issues.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={fetchData}
            className="btn-secondary px-3.5 py-2 rounded-xl text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-sm">refresh</span>
            <span>Refresh Queue</span>
          </button>
          <button
            type="button"
            onClick={() => navigate('/rule-studio')}
            className="btn-secondary px-3.5 py-2 rounded-xl text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
          >
            <span className="material-symbols-outlined text-sm">terminal</span>
            <span>Tune Rules</span>
          </button>
        </div>
      </header>

      {loadError && (
        <div className="p-3.5 rounded-xl bg-[var(--color-severity-high-bg)] border border-[var(--color-severity-high-border)] text-[var(--color-severity-high)] font-mono text-xs flex items-center justify-between gap-3">
          <span>{loadError}</span>
          <button type="button" onClick={fetchData} className="underline font-bold cursor-pointer">
            Retry
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="soc-segmented" role="tablist" aria-label="Filter remediation queue">
          {['ALL', 'CRITICAL', 'HIGH', 'DISTRIBUTED', 'RESOLVED'].map((f) => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={queueFilter === f}
              data-active={queueFilter === f}
              onClick={() => setQueueFilter(f)}
              className="soc-segmented-item text-[11px]"
            >
              {f}
            </button>
          ))}
        </div>
        <span className="font-mono text-xs text-text-muted">
          Showing <strong className="text-primary">{filteredIncidents.length}</strong> of {incidents.length} correlated issues
        </span>
      </div>

      {/* Main Split Workspace */}
      {isLoading ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-pulse">
          <div className="lg:col-span-4 h-96 rounded-2xl bg-surface-dim border border-border-muted" />
          <div className="lg:col-span-8 h-96 rounded-2xl bg-surface-dim border border-border-muted" />
        </div>
      ) : !activeIncident ? (
        <div className="glass-panel p-10 rounded-2xl border border-dashed border-border-muted text-center space-y-4">
          <span className="material-symbols-outlined text-4xl text-[var(--color-severity-low)]">verified_user</span>
          <h2 className="text-lg font-bold text-text-primary">No Active Issues in Queue</h2>
          <p className="text-xs sm:text-sm text-text-muted max-w-md mx-auto">
            Your perimeter telemetry is currently within normal baseline thresholds. Ingest sample or simulated logs from the Command Center to test guided remediation.
          </p>
          <button
            type="button"
            onClick={() => navigate('/dashboard')}
            className="btn-primary px-5 py-2.5 rounded-xl text-xs font-mono font-bold cursor-pointer"
          >
            Go to Command Center
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* LEFT PANE: Active Issue-to-Solution Queue */}
          <div className="lg:col-span-4 glass-panel rounded-2xl border border-border-muted overflow-hidden shadow-xl">
            <div className="p-4 border-b border-border-muted bg-surface-dim flex items-center justify-between font-mono text-xs">
              <span className="font-bold text-text-primary uppercase tracking-wider">Issue Queue</span>
              <span className="text-[10px] px-2 py-0.5 rounded bg-surface border border-border-muted text-primary font-bold">
                {filteredIncidents.length} ACTIVE
              </span>
            </div>

            <div className="p-3 space-y-2.5 max-h-[560px] overflow-y-auto custom-scrollbar-touch">
              {filteredIncidents.map((inc) => {
                const isSelected = activeIncident?.incident_id === inc.incident_id;
                const sev = getSeverityStyle(Number(inc.threat_score ?? 0), inc.status);
                return (
                  <button
                    key={inc.incident_id}
                    type="button"
                    onClick={() => {
                      setSelectedId(inc.incident_id);
                      setCopilotReply(null);
                    }}
                    className={`w-full text-left p-3.5 rounded-xl border transition-all cursor-pointer space-y-2 font-mono text-xs ${
                      isSelected
                        ? 'bg-primary/10 border-primary shadow-[0_0_16px_var(--color-border-glow)]'
                        : 'bg-surface-dim border-border-muted hover:border-primary/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-primary truncate">
                        #{inc.incident_id.slice(0, 12)}
                      </span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-bold border shrink-0 ${sev.badge}`}>
                        {sev.label} ({Number(inc.threat_score ?? 0).toFixed(1)})
                      </span>
                    </div>

                    <div className="font-sans font-bold text-sm text-text-primary truncate">
                      {inc.source_ip || 'Unknown Source'}
                    </div>

                    <div className="flex items-center justify-between text-[10px] text-text-muted pt-1 border-t border-border-muted/50">
                      <span>{inc.event_count || 1} events</span>
                      <span>{inc.is_distributed ? 'DISTRIBUTED' : inc.is_port_scan ? 'PORT SCAN' : 'SINGLE SOURCE'}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* RIGHT PANE: Tailored Remediation Workspace */}
          <div className="lg:col-span-8 space-y-6">
            {/* 1. Issue Summary + Resolve Action */}
            <div className="glass-panel p-5 sm:p-6 rounded-2xl border border-border-muted shadow-xl space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-border-muted pb-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                    <span className={`px-2 py-0.5 rounded font-bold border ${getSeverityStyle(Number(activeIncident.threat_score ?? 0), activeIncident.status).badge}`}>
                      {getSeverityStyle(Number(activeIncident.threat_score ?? 0), activeIncident.status).label}
                    </span>
                    <span className="text-text-dim">{activeIncident.incident_id}</span>
                  </div>
                  <h2 className="text-xl font-extrabold text-text-primary tracking-tight">
                    {playbook.title}: <span className="text-primary font-mono">{activeIncident.source_ip}</span>
                  </h2>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isResolving || activeIncident.status === 'Resolved'}
                    onClick={handleResolveIncident}
                    className="btn-primary px-4 py-2 rounded-xl text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-55"
                  >
                    <span className="material-symbols-outlined text-sm">check_circle</span>
                    <span>{activeIncident.status === 'Resolved' ? 'Resolved' : isResolving ? 'Updating...' : 'Mark Resolved'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleExportBrief}
                    className="btn-secondary px-3.5 py-2 rounded-xl text-xs font-mono font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-sm">download</span>
                    <span>Export Brief (.md)</span>
                  </button>
                </div>
              </div>

              {/* MITRE ATT&CK & D3FEND Countermeasure Mapping */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 font-mono text-xs">
                <div className="p-3 rounded-xl bg-surface-dim border border-border-muted space-y-1.5">
                  <div className="text-[10px] text-text-dim uppercase font-bold">Detected MITRE ATT&amp;CK</div>
                  <div className="flex flex-wrap gap-1.5">
                    {(activeIncident.mitre_tactics?.length ? activeIncident.mitre_tactics : ['TA0001 / Initial Access']).map((t) => (
                      <span key={t} className="px-2 py-0.5 rounded bg-[var(--color-severity-high-bg)] text-[var(--color-severity-high)] border border-[var(--color-severity-high-border)] text-[10px] font-bold">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="p-3 rounded-xl bg-surface-dim border border-border-muted space-y-1.5">
                  <div className="text-[10px] text-text-dim uppercase font-bold">Recommended MITRE D3FEND Controls</div>
                  <div className="flex flex-wrap gap-1.5">
                    {playbook.d3fend.map((c) => (
                      <span key={c} className="px-2 py-0.5 rounded bg-[var(--color-severity-low-bg)] text-[var(--color-severity-low)] border border-[var(--color-severity-low-border)] text-[10px] font-bold">
                        {c}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* 2. Guided 4-Step Remediation Playbook */}
            <div className="glass-panel p-5 sm:p-6 rounded-2xl border border-border-muted shadow-xl space-y-4">
              <div className="flex items-center justify-between border-b border-border-muted pb-3 font-mono text-xs">
                <span className="font-bold text-text-primary uppercase tracking-wider flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-base">checklist</span>
                  Guided 4-Step Remediation Playbook
                </span>
                <span className="text-[11px] text-text-muted">Click steps as you execute them</span>
              </div>

              <div className="space-y-2.5">
                {playbook.phaseSteps.map((step) => {
                  const k = `${activeIncident.incident_id}_${step.phase}`;
                  const done = Boolean(checkedSteps[k]);
                  return (
                    <button
                      key={k}
                      type="button"
                      onClick={() => toggleStep(k)}
                      className={`w-full text-left p-3.5 rounded-xl border transition-all flex items-start gap-3 cursor-pointer ${
                        done
                          ? 'bg-[var(--color-severity-low-bg)] border-[var(--color-severity-low-border)]'
                          : 'bg-surface-dim border-border-muted hover:border-primary/40'
                      }`}
                    >
                      <span className={`material-symbols-outlined text-lg mt-0.5 ${done ? 'text-[var(--color-severity-low)]' : 'text-text-dim'}`}>
                        {done ? 'check_box' : 'check_box_outline_blank'}
                      </span>
                      <div className="min-w-0">
                        <div className="font-mono text-[11px] font-bold text-primary">{step.phase}</div>
                        <div className={`font-sans text-xs sm:text-sm mt-0.5 ${done ? 'line-through text-text-muted' : 'text-text-primary'}`}>
                          {step.text}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {backendSteps.length > 0 && (
                <div className="p-3.5 rounded-xl bg-surface-dim border border-border-muted space-y-1.5">
                  <div className="font-mono text-[10px] font-bold uppercase text-secondary">
                    Engine-Generated Rule Recommendations
                  </div>
                  <ul className="list-disc list-inside space-y-1 text-xs text-text-muted font-sans">
                    {backendSteps.map((s) => (
                      <li key={s}>{s}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* 3. Copy-Ready Vendor Fix Commands */}
            <div className="glass-panel p-5 sm:p-6 rounded-2xl border border-border-muted shadow-xl space-y-4">
              <div className="flex flex-col gap-3 border-b border-border-muted pb-3.5">
                <div className="font-mono text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-base">terminal</span>
                  <span>Copy-Ready Containment Commands</span>
                </div>

                <div className="soc-segmented self-start" role="tablist" aria-label="Select vendor CLI format">
                  {VENDOR_TABS.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      role="tab"
                      aria-selected={selectedVendor === v.id}
                      data-active={selectedVendor === v.id}
                      onClick={() => setSelectedVendor(v.id)}
                      className="soc-segmented-item !text-[10px] !px-3 !py-1.5 whitespace-nowrap"
                    >
                      {v.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="relative">
                <pre className="p-4 rounded-xl bg-surface-dim border border-border-muted font-mono text-xs text-primary overflow-x-auto whitespace-pre-wrap break-all leading-relaxed">
                  {vendorCommandText}
                </pre>
                <button
                  type="button"
                  onClick={handleCopyCommand}
                  className="btn-primary px-3 py-1.5 rounded-lg font-mono text-[10px] font-bold flex items-center gap-1 mt-3 cursor-pointer"
                >
                  <span className="material-symbols-outlined text-xs">content_copy</span>
                  <span>Copy Containment Script</span>
                </button>
              </div>
            </div>

            {/* 4. Why This Fix? XAI Proof + AI Copilot */}
            <div className="glass-panel p-5 sm:p-6 rounded-2xl border border-border-muted shadow-xl space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border-muted pb-3">
                <span className="font-mono text-xs font-bold text-text-primary uppercase tracking-wider flex items-center gap-2">
                  <span className="material-symbols-outlined text-secondary text-base">psychology</span>
                  Why This Fix? // Explainable AI (XAI) Proof
                </span>
                <button
                  type="button"
                  disabled={isAskingCopilot}
                  onClick={handleAskCopilot}
                  className="btn-copilot px-3.5 py-2 rounded-xl font-mono text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  <span className="material-symbols-outlined text-sm">auto_awesome</span>
                  <span>{isAskingCopilot ? 'Consulting Copilot...' : 'Ask AI Copilot for Deeper Fix'}</span>
                </button>
              </div>

              <p className="text-xs sm:text-sm text-text-primary leading-relaxed bg-surface-dim p-3.5 rounded-xl border border-border-muted">
                {topEvent?.xai_explanation || topEvent?.explanation || `Triggered by ${activeIncident.event_count || 1} correlated events from ${activeIncident.source_ip} exceeding anomaly baseline thresholds.`}
              </p>

              {copilotReply && (
                <div className="p-4 rounded-xl bg-primary/10 border border-primary/35 space-y-2">
                  <div className="font-mono text-[10px] font-bold uppercase text-primary">
                    AI SOC Copilot Tailored Guidance
                  </div>
                  <div className="text-xs text-text-primary whitespace-pre-wrap leading-relaxed font-sans">
                    {copilotReply}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
