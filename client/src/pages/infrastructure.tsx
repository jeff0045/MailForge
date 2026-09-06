import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Server,
  Globe,
  Shield,
  ShieldAlert,
  Activity,
  AlertTriangle,
  CheckCircle,
  XCircle,
  Plus,
  Trash2,
  RefreshCw,
  Zap,
  TrendingUp,
  TrendingDown,
  Minus,
  Clock,
  BarChart3,
  History,
  Settings,
  Eye,
  Layers,
  RotateCw,
  Gauge,
  PlayCircle,
  PauseCircle,
  ArrowRight,
  Thermometer,
  Signal,
} from "lucide-react";

function ScoreBadge({ score }: { score: number | null }) {
  if (score === null) return <Badge variant="outline" data-testid="badge-score-unknown">N/A</Badge>;
  const variant = score >= 70 ? "default" : score >= 50 ? "secondary" : "destructive";
  return (
    <Badge variant={variant} data-testid={`badge-score-${score}`}>
      {score}/100
    </Badge>
  );
}

function TrendIcon({ trend }: { trend: string }) {
  if (trend === "improving") return <TrendingUp className="h-4 w-4 text-green-500" />;
  if (trend === "declining") return <TrendingDown className="h-4 w-4 text-red-500" />;
  return <Minus className="h-4 w-4 text-muted-foreground" />;
}

function StatusDot({ status }: { status: string }) {
  const color = status === "active" ? "bg-green-500" :
    status === "warmup" || status === "warming" ? "bg-blue-500" :
    status === "cooloff" ? "bg-orange-500" :
    status === "paused" || status === "draining" ? "bg-yellow-500" :
    status === "retired" ? "bg-gray-500" : "bg-red-500";
  return <span className={`inline-block h-2.5 w-2.5 rounded-full ${color}`} data-testid={`status-dot-${status}`} />;
}

function DnsStatusBadge({ status }: { status: string }) {
  if (status === "verified") return <Badge variant="default" className="text-xs" data-testid={`badge-dns-${status}`}><CheckCircle className="h-3 w-3 mr-1" />OK</Badge>;
  return <Badge variant="destructive" className="text-xs" data-testid={`badge-dns-${status}`}><XCircle className="h-3 w-3 mr-1" />Missing</Badge>;
}

function PoolStateIcon({ state }: { state: string }) {
  switch (state) {
    case "warming": return <Thermometer className="h-4 w-4 text-blue-500" />;
    case "active": return <PlayCircle className="h-4 w-4 text-green-500" />;
    case "draining": return <TrendingDown className="h-4 w-4 text-yellow-500" />;
    case "paused": return <PauseCircle className="h-4 w-4 text-orange-500" />;
    case "cooloff": return <Clock className="h-4 w-4 text-orange-400" />;
    case "retired": return <XCircle className="h-4 w-4 text-gray-500" />;
    default: return <Activity className="h-4 w-4 text-muted-foreground" />;
  }
}

export default function InfrastructurePage() {
  const { toast } = useToast();
  const [addIpOpen, setAddIpOpen] = useState(false);
  const [newIp, setNewIp] = useState({ name: "", host: "", port: "587", username: "", password: "", maxPerDay: "2000", enableWarmup: true });

  const { data: overview, isLoading } = useQuery<any>({
    queryKey: ["/api/infrastructure/overview"],
    refetchInterval: 30000,
  });

  const { data: auditHistory, isLoading: auditLoading } = useQuery<any[]>({
    queryKey: ["/api/infrastructure/audit-history"],
  });

  const { data: actionHistory, isLoading: actionLoading } = useQuery<any[]>({
    queryKey: ["/api/infrastructure/action-history"],
  });

  const { data: transitionLog } = useQuery<any[]>({
    queryKey: ["/api/infrastructure/transition-log"],
  });

  const { data: nodeSentinel } = useQuery<any>({
    queryKey: ["/api/infrastructure/node-sentinel"],
    refetchInterval: 15000,
  });

  const runAuditMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/audit"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/audit-history"] });
      toast({ title: "Audit Complete", description: "Daily infrastructure audit finished" });
    },
    onError: () => toast({ title: "Audit Failed", variant: "destructive" }),
  });

  const drainMutation = useMutation({
    mutationFn: (nodeId: number) => apiRequest("POST", `/api/infrastructure/drain/${nodeId}`, { reason: "Manual drain from dashboard" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/action-history"] });
      toast({ title: "IP Drained", description: "Node has been paused and removed from rotation" });
    },
  });

  const activateMutation = useMutation({
    mutationFn: (nodeId: number) => apiRequest("POST", `/api/infrastructure/activate/${nodeId}`, { reason: "Manual activation from dashboard" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/action-history"] });
      toast({ title: "IP Activated", description: "Node has been re-activated" });
    },
  });

  const evaluateMutation = useMutation({
    mutationFn: (nodeId: number) => apiRequest("POST", `/api/infrastructure/evaluate-ip/${nodeId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      toast({ title: "Evaluation Complete" });
    },
  });

  const addIpMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/add-ip", {
      name: newIp.name,
      host: newIp.host,
      port: parseInt(newIp.port),
      username: newIp.username,
      password: newIp.password,
      maxPerDay: parseInt(newIp.maxPerDay),
      enableWarmup: newIp.enableWarmup,
    }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/action-history"] });
      setAddIpOpen(false);
      setNewIp({ name: "", host: "", port: "587", username: "", password: "", maxPerDay: "2000", enableWarmup: true });
      toast({ title: "IP Added", description: "New IP added and warmup started" });
    },
    onError: () => toast({ title: "Failed to add IP", variant: "destructive" }),
  });

  const lifecycleCheckMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/pool/lifecycle-check"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/transition-log"] });
      toast({ title: "Lifecycle Check Complete", description: "Pool lifecycle evaluation finished" });
    },
    onError: () => toast({ title: "Lifecycle Check Failed", variant: "destructive" }),
  });

  const reputationCheckMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/monitor/run-check"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      toast({ title: "Reputation Check Complete", description: "Hourly reputation evaluation finished" });
    },
    onError: () => toast({ title: "Reputation Check Failed", variant: "destructive" }),
  });

  const toggleRuleMutation = useMutation({
    mutationFn: ({ id, enabled }: { id: number; enabled: boolean }) =>
      apiRequest("PATCH", `/api/infrastructure/automation-rules/${id}`, { enabled }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/overview"] });
      toast({ title: "Rule Updated" });
    },
  });

  const dnsAuditMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/dns-audit"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/node-sentinel"] });
      toast({ title: "DNS Audit Complete", description: "Domain DNS records have been audited" });
    },
    onError: () => toast({ title: "DNS Audit Failed", variant: "destructive" }),
  });

  const evaluateCircuitBreakerMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/infrastructure/circuit-breaker/evaluate"),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/node-sentinel"] });
      toast({ title: "Circuit Breaker Evaluation Complete" });
    },
    onError: () => toast({ title: "Evaluation Failed", variant: "destructive" }),
  });

  const resetCircuitBreakerMutation = useMutation({
    mutationFn: (nodeId: string) => apiRequest("POST", `/api/infrastructure/circuit-breaker/reset/${nodeId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/infrastructure/node-sentinel"] });
      toast({ title: "Circuit Breaker Reset", description: "Node circuit breaker has been reset" });
    },
    onError: () => toast({ title: "Reset Failed", variant: "destructive" }),
  });

  if (isLoading) {
    return (
      <div className="p-6 space-y-4" data-testid="loading-infrastructure">
        <div className="h-8 bg-muted animate-pulse rounded-md w-64" />
        <div className="grid grid-cols-4 gap-4">
          {[1, 2, 3, 4].map(i => <div key={i} className="h-24 bg-muted animate-pulse rounded-md" />)}
        </div>
      </div>
    );
  }

  const summary = overview?.summary;
  const nodes = overview?.nodes || [];
  const domains = overview?.domains || [];
  const lastAudit = overview?.lastAudit;
  const pool = overview?.pool;
  const domainRotation = overview?.domainRotation;
  const monitor = overview?.monitor;
  const automationRules = overview?.automationRules || [];

  return (
    <div className="p-6 space-y-6 max-w-[1400px] mx-auto" data-testid="page-infrastructure">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2" data-testid="text-page-title">
            <Server className="h-6 w-6" />
            Infrastructure Management
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Autonomous IP/domain lifecycle management with reputation-driven automation
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="outline"
            onClick={() => reputationCheckMutation.mutate()}
            disabled={reputationCheckMutation.isPending}
            data-testid="button-run-reputation-check"
          >
            <Gauge className="h-4 w-4 mr-1" />
            {reputationCheckMutation.isPending ? "Checking..." : "Reputation Check"}
          </Button>
          <Button
            variant="outline"
            onClick={() => lifecycleCheckMutation.mutate()}
            disabled={lifecycleCheckMutation.isPending}
            data-testid="button-run-lifecycle-check"
          >
            <RotateCw className="h-4 w-4 mr-1" />
            {lifecycleCheckMutation.isPending ? "Running..." : "Lifecycle Check"}
          </Button>
          <Button
            variant="outline"
            onClick={() => runAuditMutation.mutate()}
            disabled={runAuditMutation.isPending}
            data-testid="button-run-audit"
          >
            <Activity className="h-4 w-4 mr-1" />
            {runAuditMutation.isPending ? "Auditing..." : "Run Audit"}
          </Button>
          <Dialog open={addIpOpen} onOpenChange={setAddIpOpen}>
            <DialogTrigger asChild>
              <Button data-testid="button-add-ip">
                <Plus className="h-4 w-4 mr-1" />
                Add IP
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Add New Sending IP</DialogTitle>
              </DialogHeader>
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label>Name</Label>
                    <Input placeholder="OVH VPS IP12" value={newIp.name} onChange={e => setNewIp({ ...newIp, name: e.target.value })} data-testid="input-ip-name" />
                  </div>
                  <div>
                    <Label>IP Address / Host</Label>
                    <Input placeholder="192.168.1.100" value={newIp.host} onChange={e => setNewIp({ ...newIp, host: e.target.value })} data-testid="input-ip-host" />
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-4">
                  <div>
                    <Label>Port</Label>
                    <Input type="number" value={newIp.port} onChange={e => setNewIp({ ...newIp, port: e.target.value })} data-testid="input-ip-port" />
                  </div>
                  <div>
                    <Label>Username</Label>
                    <Input value={newIp.username} onChange={e => setNewIp({ ...newIp, username: e.target.value })} data-testid="input-ip-username" />
                  </div>
                  <div>
                    <Label>Password</Label>
                    <Input type="password" value={newIp.password} onChange={e => setNewIp({ ...newIp, password: e.target.value })} data-testid="input-ip-password" />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <Label>Max Per Day</Label>
                    <Input type="number" value={newIp.maxPerDay} onChange={e => setNewIp({ ...newIp, maxPerDay: e.target.value })} data-testid="input-ip-max-per-day" />
                  </div>
                  <div>
                    <Label>Warmup</Label>
                    <Select value={newIp.enableWarmup ? "yes" : "no"} onValueChange={v => setNewIp({ ...newIp, enableWarmup: v === "yes" })}>
                      <SelectTrigger data-testid="select-warmup">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="yes">Enable Warmup</SelectItem>
                        <SelectItem value="no">No Warmup</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <Button className="w-full" onClick={() => addIpMutation.mutate()} disabled={addIpMutation.isPending || !newIp.name || !newIp.host} data-testid="button-confirm-add-ip">
                  {addIpMutation.isPending ? "Adding..." : "Add IP & Start Warmup"}
                </Button>
              </div>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-4">
        <Card data-testid="card-summary-nodes">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Active / Total</p>
                <p className="text-2xl font-bold">{summary?.activeNodes || 0}<span className="text-sm text-muted-foreground font-normal">/{summary?.totalNodes || 0}</span></p>
              </div>
              <Server className="h-7 w-7 text-muted-foreground" />
            </div>
          </CardContent>
        </Card>
        <Card data-testid="card-summary-warming">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Warming</p>
                <p className="text-2xl font-bold">{summary?.warmingNodes || 0}</p>
              </div>
              <Thermometer className="h-7 w-7 text-blue-400" />
            </div>
          </CardContent>
        </Card>
        <Card data-testid="card-summary-capacity">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Daily Capacity</p>
                <p className="text-2xl font-bold">{(summary?.totalCapacity || 0).toLocaleString()}</p>
              </div>
              <Zap className="h-7 w-7 text-muted-foreground" />
            </div>
          </CardContent>
        </Card>
        <Card data-testid="card-summary-reputation">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Avg Score</p>
                <p className="text-2xl font-bold">{summary?.avgReputationScore ?? "---"}<span className="text-sm text-muted-foreground font-normal">/100</span></p>
              </div>
              <Shield className="h-7 w-7 text-muted-foreground" />
            </div>
          </CardContent>
        </Card>
        <Card data-testid="card-summary-domains">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Domains</p>
                <p className="text-2xl font-bold">{summary?.activeDomains || 0}<span className="text-sm text-muted-foreground font-normal">/{summary?.totalDomains || 0}</span></p>
              </div>
              <Globe className="h-7 w-7 text-muted-foreground" />
            </div>
          </CardContent>
        </Card>
        <Card data-testid="card-summary-utilization">
          <CardContent className="pt-4 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs text-muted-foreground">Utilization</p>
                <p className="text-2xl font-bold">{summary?.utilization || 0}%</p>
              </div>
              <BarChart3 className="h-7 w-7 text-muted-foreground" />
            </div>
          </CardContent>
        </Card>
      </div>

      {pool && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card data-testid="card-pool-overview">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Layers className="h-4 w-4" />
                IP Pool Status
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="p-2 rounded-md bg-green-500/10">
                    <p className="text-lg font-bold text-green-600 dark:text-green-400">{pool.byState?.active || 0}</p>
                    <p className="text-xs text-muted-foreground">Active</p>
                  </div>
                  <div className="p-2 rounded-md bg-blue-500/10">
                    <p className="text-lg font-bold text-blue-600 dark:text-blue-400">{pool.byState?.warming || 0}</p>
                    <p className="text-xs text-muted-foreground">Warming</p>
                  </div>
                  <div className="p-2 rounded-md bg-orange-500/10">
                    <p className="text-lg font-bold text-orange-600 dark:text-orange-400">{(pool.byState?.paused || 0) + (pool.byState?.cooloff || 0) + (pool.byState?.draining || 0)}</p>
                    <p className="text-xs text-muted-foreground">Paused/Cool</p>
                  </div>
                </div>
                <div className={`flex items-center gap-2 p-2 rounded-md text-sm ${pool.reserveAdequate ? 'bg-green-500/10' : 'bg-red-500/10'}`}>
                  {pool.reserveAdequate ? (
                    <CheckCircle className="h-4 w-4 text-green-500 shrink-0" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 text-red-500 shrink-0" />
                  )}
                  <span className="text-xs">{pool.reserveRecommendation || "Reserve pool healthy"}</span>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card data-testid="card-domain-rotation-overview">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <RotateCw className="h-4 w-4" />
                Domain Rotation
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Active Domains</span>
                  <Badge variant="default">{domainRotation?.activeDomains || 0}</Badge>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Paused Domains</span>
                  <Badge variant={domainRotation?.pausedDomains > 0 ? "destructive" : "secondary"}>{domainRotation?.pausedDomains || 0}</Badge>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Total Weight</span>
                  <span className="font-mono text-xs">{domainRotation?.totalWeight?.toFixed(2) || "0.00"}</span>
                </div>
                {domainRotation?.domains?.map((d: any) => (
                  <div key={d.domain} className="flex items-center justify-between gap-2 text-xs py-1 border-t" data-testid={`rotation-domain-${d.domain}`}>
                    <div className="flex items-center gap-1.5">
                      <StatusDot status={d.paused ? "paused" : "active"} />
                      <span className="font-medium">{d.domain}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground">w:{d.weight?.toFixed(2)}</span>
                      <span className="text-muted-foreground">{d.utilization || 0}%</span>
                    </div>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card data-testid="card-monitor-status">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Eye className="h-4 w-4" />
                Reputation Monitor
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Status</span>
                  <Badge variant={monitor?.isRunning ? "default" : "secondary"}>
                    {monitor?.isRunning ? "Active" : "Stopped"}
                  </Badge>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Checks Run</span>
                  <span className="font-mono text-xs">{monitor?.checksPerformed || 0}</span>
                </div>
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-muted-foreground">Actions Taken</span>
                  <span className="font-mono text-xs">{monitor?.actionsTriggered || 0}</span>
                </div>
                {monitor?.lastCheck && (
                  <>
                    <div className="flex items-center justify-between gap-2 text-sm border-t pt-2">
                      <span className="text-muted-foreground">Last Check</span>
                      <span className="text-xs">{monitor?.lastCheck?.timestamp ? new Date(monitor.lastCheck.timestamp).toLocaleTimeString() : "Never"}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-muted-foreground">Nodes Checked</span>
                      <span className="font-mono text-xs">{monitor?.lastCheck?.nodesChecked || 0}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-muted-foreground">Alerts</span>
                      <Badge variant={(monitor?.lastCheck?.alerts || 0) > 0 ? "destructive" : "secondary"} className="text-xs">
                        {monitor?.lastCheck?.alerts || 0}
                      </Badge>
                    </div>
                  </>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {lastAudit && lastAudit.findings && (lastAudit.findings as any[]).length > 0 && (
        <Card data-testid="card-audit-findings">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-yellow-500" />
              Last Audit Findings
              <span className="text-xs text-muted-foreground">({new Date(lastAudit.createdAt).toLocaleString()})</span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {(lastAudit.findings as any[]).slice(0, 8).map((f: any, i: number) => (
                <div key={i} className="flex items-start gap-2 text-sm" data-testid={`finding-${i}`}>
                  {f.severity === "critical" ? <XCircle className="h-4 w-4 text-red-500 mt-0.5 shrink-0" /> :
                   f.severity === "high" ? <AlertTriangle className="h-4 w-4 text-orange-500 mt-0.5 shrink-0" /> :
                   <Activity className="h-4 w-4 text-yellow-500 mt-0.5 shrink-0" />}
                  <span className={f.severity === "critical" ? "text-red-600 dark:text-red-400" : ""}>{f.message}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <Tabs defaultValue="node-sentinel" data-testid="tabs-infrastructure">
        <TabsList>
          <TabsTrigger value="node-sentinel" data-testid="tab-node-sentinel">
            <Shield className="h-4 w-4 mr-1" />
            Node Sentinel
          </TabsTrigger>
          <TabsTrigger value="nodes" data-testid="tab-nodes">
            <Server className="h-4 w-4 mr-1" />
            IP Pool ({nodes.length})
          </TabsTrigger>
          <TabsTrigger value="domains" data-testid="tab-domains">
            <Globe className="h-4 w-4 mr-1" />
            Domains ({domains.length})
          </TabsTrigger>
          <TabsTrigger value="automation" data-testid="tab-automation">
            <Settings className="h-4 w-4 mr-1" />
            Automation Rules ({automationRules.length})
          </TabsTrigger>
          <TabsTrigger value="history" data-testid="tab-history">
            <History className="h-4 w-4 mr-1" />
            History
          </TabsTrigger>
        </TabsList>

        <TabsContent value="node-sentinel">
          <div className="space-y-6">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <Card data-testid="card-sentinel-circuit-breaker">
                <CardContent className="pt-4 pb-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-xs text-muted-foreground flex items-center gap-1"><ShieldAlert className="h-3 w-3" /> Circuit Breaker</p>
                      <p className={`text-2xl font-bold font-mono ${(nodeSentinel?.circuitBreaker?.openNodes || 0) > 0 ? 'text-red-500' : 'text-green-500'}`}>
                        {nodeSentinel?.circuitBreaker?.openNodes || 0}
                        <span className="text-sm text-muted-foreground font-normal">/{nodeSentinel?.circuitBreaker?.totalNodes || 0}</span>
                      </p>
                      <p className="text-xs text-muted-foreground">{(nodeSentinel?.circuitBreaker?.openNodes || 0) === 0 ? 'All circuits closed' : 'Open circuits'}</p>
                    </div>
                    <Button
                      size="icon"
                      variant="ghost"
                      onClick={() => evaluateCircuitBreakerMutation.mutate()}
                      disabled={evaluateCircuitBreakerMutation.isPending}
                      data-testid="button-evaluate-circuit-breakers"
                    >
                      <RefreshCw className={`h-4 w-4 ${evaluateCircuitBreakerMutation.isPending ? 'animate-spin' : ''}`} />
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Card data-testid="card-sentinel-tier-balance">
                <CardContent className="pt-4 pb-4">
                  <div>
                    <p className="text-xs text-muted-foreground flex items-center gap-1"><Layers className="h-3 w-3" /> Tier Balance</p>
                    <div className="flex items-baseline gap-2 mt-1">
                      <span className="text-lg font-bold font-mono">{nodeSentinel?.tierBalance?.established || 0}</span>
                      <span className="text-xs text-muted-foreground">established</span>
                      <span className="text-muted-foreground">/</span>
                      <span className="text-lg font-bold font-mono">{nodeSentinel?.tierBalance?.warmup || 0}</span>
                      <span className="text-xs text-muted-foreground">warmup</span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">Weight: 70% / 30%</p>
                  </div>
                </CardContent>
              </Card>

              <Card data-testid="card-sentinel-dns-authority">
                <CardContent className="pt-4 pb-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-xs text-muted-foreground flex items-center gap-1"><Globe className="h-3 w-3" /> DNS Authority</p>
                      <p className="text-2xl font-bold font-mono">{nodeSentinel?.dnsAuthority?.domainsChecked || 0}</p>
                      <p className="text-xs text-muted-foreground">domains checked</p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => dnsAuditMutation.mutate()}
                      disabled={dnsAuditMutation.isPending}
                      data-testid="button-run-dns-audit"
                    >
                      {dnsAuditMutation.isPending ? "Auditing..." : "Run Audit"}
                    </Button>
                  </div>
                </CardContent>
              </Card>

              <Card data-testid="card-sentinel-batch-cycling">
                <CardContent className="pt-4 pb-4">
                  <div>
                    <p className="text-xs text-muted-foreground flex items-center gap-1"><RefreshCw className="h-3 w-3" /> Batch Cycling</p>
                    <p className="text-2xl font-bold font-mono">{nodeSentinel?.batchCycling?.activeBatchAssignments || 0}</p>
                    <p className="text-xs text-muted-foreground">active assignments (cycle: 500)</p>
                  </div>
                </CardContent>
              </Card>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Card data-testid="card-sentinel-established-tier">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base flex items-center gap-2">
                    <Layers className="h-4 w-4" />
                    Established Tier (70%)
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {(nodeSentinel?.nodes || []).filter((n: any) => n.tier === "established").map((node: any) => (
                      <div key={node.id} className="p-3 rounded-md border space-y-2" data-testid={`sentinel-node-established-${node.id}`}>
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2">
                            <StatusDot status={node.status} />
                            <span className="font-medium text-sm">{node.name}</span>
                            <span className="text-xs text-muted-foreground font-mono">{node.host}</span>
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {node.circuitBreaker?.state === "open" && (
                              <>
                                <Badge variant="destructive" className="text-xs" data-testid={`badge-cb-open-${node.id}`}>
                                  <ShieldAlert className="h-3 w-3 mr-1" />
                                  Open
                                </Badge>
                                <span className="text-xs text-muted-foreground font-mono">
                                  {(() => {
                                    const ms = node.circuitBreaker?.remainingCooldownMs || 0;
                                    const h = Math.floor(ms / 3600000);
                                    const m = Math.floor((ms % 3600000) / 60000);
                                    return `${h}h ${m}m`;
                                  })()}
                                </span>
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  onClick={() => resetCircuitBreakerMutation.mutate(String(node.id))}
                                  disabled={resetCircuitBreakerMutation.isPending}
                                  data-testid={`button-reset-cb-${node.id}`}
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            )}
                            {node.circuitBreaker?.state === "half_open" && (
                              <Badge variant="secondary" className="text-xs bg-yellow-500/15 text-yellow-700 dark:text-yellow-400" data-testid={`badge-cb-halfopen-${node.id}`}>
                                <Signal className="h-3 w-3 mr-1" />
                                Testing
                              </Badge>
                            )}
                            {node.circuitBreaker?.state === "closed" && (
                              <Badge variant="outline" className="text-xs" data-testid={`badge-cb-closed-${node.id}`}>
                                <CheckCircle className="h-3 w-3 mr-1" />
                                Closed
                              </Badge>
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <p className="text-xs text-muted-foreground mb-1">Warmup Progress</p>
                            <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                              <div className="h-full bg-blue-500 rounded-full" style={{ width: `${Math.min(100, node.warmupProgress || 0)}%` }} />
                            </div>
                            <p className="text-xs font-mono text-muted-foreground mt-0.5">{node.warmupProgress || 0}%</p>
                          </div>
                          <div>
                            <p className="text-xs text-muted-foreground mb-1">Capacity Used</p>
                            <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                              <div className="h-full bg-green-500 rounded-full" style={{ width: `${Math.min(100, node.capacityUsed || 0)}%` }} />
                            </div>
                            <p className="text-xs font-mono text-muted-foreground mt-0.5">{node.capacityUsed || 0}%</p>
                          </div>
                        </div>
                      </div>
                    ))}
                    {(nodeSentinel?.nodes || []).filter((n: any) => n.tier === "established").length === 0 && (
                      <p className="text-sm text-muted-foreground text-center py-4">No established tier nodes</p>
                    )}
                  </div>
                </CardContent>
              </Card>

              <Card data-testid="card-sentinel-warmup-tier">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base flex items-center gap-2">
                    <Thermometer className="h-4 w-4" />
                    Warmup Tier (30%)
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3">
                    {(nodeSentinel?.nodes || []).filter((n: any) => n.tier === "warmup").map((node: any) => (
                      <div key={node.id} className="p-3 rounded-md border space-y-2" data-testid={`sentinel-node-warmup-${node.id}`}>
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2">
                            <StatusDot status={node.status} />
                            <span className="font-medium text-sm">{node.name}</span>
                            <span className="text-xs text-muted-foreground font-mono">{node.host}</span>
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {node.circuitBreaker?.state === "open" && (
                              <>
                                <Badge variant="destructive" className="text-xs" data-testid={`badge-cb-open-${node.id}`}>
                                  <ShieldAlert className="h-3 w-3 mr-1" />
                                  Open
                                </Badge>
                                <span className="text-xs text-muted-foreground font-mono">
                                  {(() => {
                                    const ms = node.circuitBreaker?.remainingCooldownMs || 0;
                                    const h = Math.floor(ms / 3600000);
                                    const m = Math.floor((ms % 3600000) / 60000);
                                    return `${h}h ${m}m`;
                                  })()}
                                </span>
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  onClick={() => resetCircuitBreakerMutation.mutate(String(node.id))}
                                  disabled={resetCircuitBreakerMutation.isPending}
                                  data-testid={`button-reset-cb-${node.id}`}
                                >
                                  <RefreshCw className="h-3.5 w-3.5" />
                                </Button>
                              </>
                            )}
                            {node.circuitBreaker?.state === "half_open" && (
                              <Badge variant="secondary" className="text-xs bg-yellow-500/15 text-yellow-700 dark:text-yellow-400" data-testid={`badge-cb-halfopen-${node.id}`}>
                                <Signal className="h-3 w-3 mr-1" />
                                Testing
                              </Badge>
                            )}
                            {node.circuitBreaker?.state === "closed" && (
                              <Badge variant="outline" className="text-xs" data-testid={`badge-cb-closed-${node.id}`}>
                                <CheckCircle className="h-3 w-3 mr-1" />
                                Closed
                              </Badge>
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <p className="text-xs text-muted-foreground mb-1">Warmup Progress</p>
                            <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                              <div className="h-full bg-blue-500 rounded-full" style={{ width: `${Math.min(100, node.warmupProgress || 0)}%` }} />
                            </div>
                            <p className="text-xs font-mono text-muted-foreground mt-0.5">{node.warmupProgress || 0}%</p>
                          </div>
                          <div>
                            <p className="text-xs text-muted-foreground mb-1">Capacity Used</p>
                            <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                              <div className="h-full bg-green-500 rounded-full" style={{ width: `${Math.min(100, node.capacityUsed || 0)}%` }} />
                            </div>
                            <p className="text-xs font-mono text-muted-foreground mt-0.5">{node.capacityUsed || 0}%</p>
                          </div>
                        </div>
                      </div>
                    ))}
                    {(nodeSentinel?.nodes || []).filter((n: any) => n.tier === "warmup").length === 0 && (
                      <p className="text-sm text-muted-foreground text-center py-4">No warmup tier nodes</p>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card data-testid="card-sentinel-domain-grid">
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Globe className="h-4 w-4" />
                  Domain Sentinel Grid
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="text-left py-2 px-2">Domain</th>
                        <th className="text-center py-2 px-2">Warmup</th>
                        <th className="text-center py-2 px-2">SPF</th>
                        <th className="text-center py-2 px-2">DKIM</th>
                        <th className="text-center py-2 px-2">DMARC</th>
                        <th className="text-right py-2 px-2">Sent Today</th>
                        <th className="text-center py-2 px-2">Engagement</th>
                        <th className="text-left py-2 px-2">Batch Assignment</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(nodeSentinel?.domains || []).map((domain: any) => (
                        <tr key={domain.id || domain.domain} className="border-b last:border-0" data-testid={`sentinel-domain-${domain.id || domain.domain}`}>
                          <td className="py-2 px-2 font-medium">{domain.domain}</td>
                          <td className="py-2 px-2">
                            <div className="flex flex-col items-center gap-1">
                              <Badge variant={domain.warmupStatus === "ready" ? "default" : "secondary"} className="text-xs">
                                {domain.warmupStatus || "unknown"}
                              </Badge>
                              <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                                <div className="h-full bg-blue-500 rounded-full" style={{ width: `${Math.min(100, domain.warmupProgress || 0)}%` }} />
                              </div>
                            </div>
                          </td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.spfStatus || "missing"} /></td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.dkimStatus || "missing"} /></td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.dmarcStatus || "missing"} /></td>
                          <td className="py-2 px-2 text-right font-mono text-xs">{(domain.sentToday || 0).toLocaleString()}</td>
                          <td className="py-2 px-2 text-center">
                            <span className="font-mono text-xs">{domain.engagementScore != null ? `${domain.engagementScore}%` : 'N/A'}</span>
                          </td>
                          <td className="py-2 px-2 text-left">
                            {domain.activeBatchAssignment ? (
                              <Badge variant="outline" className="text-xs">{domain.activeBatchAssignment}</Badge>
                            ) : (
                              <span className="text-xs text-muted-foreground">None</span>
                            )}
                          </td>
                        </tr>
                      ))}
                      {(nodeSentinel?.domains || []).length === 0 && (
                        <tr><td colSpan={8} className="py-4 text-center text-muted-foreground">No domains in sentinel view</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card data-testid="card-sentinel-event-log">
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4" />
                  Circuit Breaker Event Log
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                  {(nodeSentinel?.circuitBreaker?.recentEvents || [])
                    .slice()
                    .sort((a: any, b: any) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
                    .map((event: any, i: number) => (
                      <div key={i} className="flex items-center gap-3 py-1.5 border-b last:border-0 text-sm" data-testid={`sentinel-event-${i}`}>
                        <span className="text-xs text-muted-foreground font-mono shrink-0">
                          {new Date(event.timestamp).toLocaleString()}
                        </span>
                        <span className="text-xs font-medium shrink-0">Node {event.nodeId}</span>
                        <Badge
                          variant={event.type === "trip" ? "destructive" : event.type === "reset" ? "default" : event.type === "half_open" ? "secondary" : "outline"}
                          className="text-xs shrink-0"
                          data-testid={`badge-event-type-${i}`}
                        >
                          {event.type}
                        </Badge>
                        <span className="text-xs text-muted-foreground truncate">{event.reason}</span>
                      </div>
                    ))}
                  {(nodeSentinel?.circuitBreaker?.recentEvents || []).length === 0 && (
                    <p className="text-sm text-muted-foreground text-center py-4">No circuit breaker events recorded</p>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="nodes">
          <Card data-testid="card-node-grid">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Server className="h-4 w-4" />
                IP Pool Health Grid
                <span className="text-xs text-muted-foreground font-normal ml-auto">
                  Lifecycle: Warming {String.fromCharCode(8594)} Active {String.fromCharCode(8594)} Draining {String.fromCharCode(8594)} Cooloff {String.fromCharCode(8594)} Re-warmup
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="text-left py-2 px-2">Node</th>
                      <th className="text-left py-2 px-2">Type</th>
                      <th className="text-left py-2 px-2">State</th>
                      <th className="text-center py-2 px-2">Score</th>
                      <th className="text-center py-2 px-2">Trend</th>
                      <th className="text-right py-2 px-2">Sent/Cap</th>
                      <th className="text-center py-2 px-2">Warmup</th>
                      <th className="text-center py-2 px-2">Blacklists</th>
                      <th className="text-center py-2 px-2">Errors</th>
                      <th className="text-right py-2 px-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {nodes.map((node: any) => (
                      <tr key={node.id} className="border-b last:border-0 hover-elevate" data-testid={`row-node-${node.id}`}>
                        <td className="py-2 px-2">
                          <div className="flex items-center gap-2">
                            <StatusDot status={node.status} />
                            <span className="font-medium">{node.name}</span>
                          </div>
                          {node.host && <p className="text-xs text-muted-foreground ml-4">{node.host}</p>}
                        </td>
                        <td className="py-2 px-2">
                          <Badge variant="outline" className="text-xs">{node.type}</Badge>
                        </td>
                        <td className="py-2 px-2">
                          <div className="flex items-center gap-1.5">
                            <PoolStateIcon state={node.status} />
                            <Badge variant={node.status === "active" ? "default" : node.status === "warmup" ? "secondary" : "destructive"} className="text-xs">
                              {node.status}
                            </Badge>
                          </div>
                        </td>
                        <td className="py-2 px-2 text-center">
                          <ScoreBadge score={node.reputationScore} />
                        </td>
                        <td className="py-2 px-2 text-center">
                          <TrendIcon trend={node.reputationTrend} />
                        </td>
                        <td className="py-2 px-2 text-right text-xs">
                          {(node.sentToday || 0).toLocaleString()}/{(node.maxPerDay || 0).toLocaleString()}
                        </td>
                        <td className="py-2 px-2 text-center">
                          {node.warmupEnabled ? (
                            <Badge variant="outline" className="text-xs">
                              Day {node.warmupDay || 0}
                            </Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">Off</span>
                          )}
                        </td>
                        <td className="py-2 px-2 text-center">
                          {node.blacklistHits?.length > 0 ? (
                            <Badge variant="destructive" className="text-xs" data-testid={`badge-blacklist-${node.id}`}>
                              {node.blacklistHits.length} hit(s)
                            </Badge>
                          ) : (
                            <CheckCircle className="h-4 w-4 text-green-500 mx-auto" />
                          )}
                        </td>
                        <td className="py-2 px-2 text-center">
                          {node.connectionErrors > 0 ? (
                            <span className="text-xs text-red-500 font-medium">{node.connectionErrors}</span>
                          ) : (
                            <span className="text-xs text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="py-2 px-2 text-right">
                          <div className="flex items-center justify-end gap-1">
                            <Button size="icon" variant="ghost" onClick={() => evaluateMutation.mutate(node.id)} disabled={evaluateMutation.isPending} data-testid={`button-evaluate-${node.id}`}>
                              <RefreshCw className="h-3.5 w-3.5" />
                            </Button>
                            {node.status === "active" || node.status === "warmup" ? (
                              <Button size="icon" variant="ghost" onClick={() => drainMutation.mutate(node.id)} disabled={drainMutation.isPending} data-testid={`button-drain-${node.id}`}>
                                <Trash2 className="h-3.5 w-3.5 text-red-500" />
                              </Button>
                            ) : (
                              <Button size="icon" variant="ghost" onClick={() => activateMutation.mutate(node.id)} disabled={activateMutation.isPending} data-testid={`button-activate-${node.id}`}>
                                <Zap className="h-3.5 w-3.5 text-green-500" />
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="domains">
          <Card data-testid="card-domain-grid">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Globe className="h-4 w-4" />
                Domain Health & Rotation
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="text-left py-2 px-2">Domain</th>
                      <th className="text-center py-2 px-2">SPF</th>
                      <th className="text-center py-2 px-2">DKIM</th>
                      <th className="text-center py-2 px-2">DMARC</th>
                      <th className="text-center py-2 px-2">Warmup</th>
                      <th className="text-right py-2 px-2">Sent/Limit</th>
                      <th className="text-center py-2 px-2">Rotation Weight</th>
                      <th className="text-center py-2 px-2">Health</th>
                    </tr>
                  </thead>
                  <tbody>
                    {domains.map((domain: any) => {
                      const rotDomain = domainRotation?.domains?.find((d: any) => d.domain === domain.domain);
                      return (
                        <tr key={domain.id} className="border-b last:border-0" data-testid={`row-domain-${domain.id}`}>
                          <td className="py-2 px-2 font-medium">
                            <div className="flex items-center gap-2">
                              <StatusDot status={rotDomain?.paused ? "paused" : "active"} />
                              {domain.domain}
                            </div>
                          </td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.spfStatus} /></td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.dkimStatus} /></td>
                          <td className="py-2 px-2 text-center"><DnsStatusBadge status={domain.dmarcStatus} /></td>
                          <td className="py-2 px-2 text-center">
                            <Badge variant={domain.warmupStatus === "ready" ? "default" : domain.warmupStatus === "warming" ? "secondary" : "outline"} className="text-xs">
                              {domain.warmupStatus} {domain.warmupDay > 0 && `(D${domain.warmupDay})`}
                            </Badge>
                          </td>
                          <td className="py-2 px-2 text-right text-xs">
                            {domain.sentToday}/{domain.softDailyLimit}
                          </td>
                          <td className="py-2 px-2 text-center">
                            {rotDomain ? (
                              <div className="flex items-center justify-center gap-1">
                                <div className="w-16 h-1.5 bg-muted rounded-full overflow-hidden">
                                  <div
                                    className="h-full bg-primary rounded-full"
                                    style={{ width: `${Math.min(100, (rotDomain.weight / (domainRotation?.totalWeight || 1)) * 100)}%` }}
                                  />
                                </div>
                                <span className="text-xs text-muted-foreground font-mono">{rotDomain.weight?.toFixed(2)}</span>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">N/A</span>
                            )}
                          </td>
                          <td className="py-2 px-2 text-center">
                            {domain.dnsHealthy ? (
                              <CheckCircle className="h-4 w-4 text-green-500 mx-auto" />
                            ) : (
                              <AlertTriangle className="h-4 w-4 text-yellow-500 mx-auto" />
                            )}
                          </td>
                        </tr>
                      );
                    })}
                    {domains.length === 0 && (
                      <tr><td colSpan={8} className="py-4 text-center text-muted-foreground">No domains configured</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="automation">
          <Card data-testid="card-automation-rules">
            <CardHeader className="pb-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Settings className="h-4 w-4" />
                Automation Rules
                <span className="text-xs text-muted-foreground font-normal">
                  Configure automated IP/domain lifecycle actions
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="space-y-3">
                {automationRules.map((rule: any) => (
                  <div
                    key={rule.id}
                    className={`flex items-center justify-between gap-4 p-3 rounded-md border ${rule.enabled ? 'border-border' : 'border-border opacity-60'}`}
                    data-testid={`automation-rule-${rule.id}`}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">{rule.name}</span>
                        <Badge variant="outline" className="text-xs">{rule.ruleType}</Badge>
                        <Badge variant="secondary" className="text-xs">{rule.action}</Badge>
                      </div>
                      {rule.description && (
                        <p className="text-xs text-muted-foreground mt-1">{rule.description}</p>
                      )}
                      <div className="flex items-center gap-3 mt-1.5 text-xs text-muted-foreground flex-wrap">
                        <span>Metric: <span className="font-mono">{rule.metric}</span></span>
                        <span>Threshold: <span className="font-mono">{rule.threshold}</span></span>
                        <span>Cooldown: <span className="font-mono">{rule.cooldownMinutes}min</span></span>
                        {rule.lastTriggeredAt && (
                          <span>Last: {new Date(rule.lastTriggeredAt).toLocaleString()}</span>
                        )}
                      </div>
                    </div>
                    <Switch
                      checked={rule.enabled}
                      onCheckedChange={(checked) => toggleRuleMutation.mutate({ id: rule.id, enabled: checked })}
                      data-testid={`switch-rule-${rule.id}`}
                    />
                  </div>
                ))}
                {automationRules.length === 0 && (
                  <p className="text-sm text-muted-foreground text-center py-4">No automation rules configured</p>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="history">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Card data-testid="card-audit-history">
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <History className="h-4 w-4" />
                  Audit History
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                  {auditLoading && <div className="space-y-2">{[1,2,3].map(i => <div key={i} className="h-10 bg-muted animate-pulse rounded-md" />)}</div>}
                  {auditHistory?.map((audit: any) => (
                    <div key={audit.id} className="flex items-center justify-between gap-2 py-1.5 border-b last:border-0 text-sm" data-testid={`audit-run-${audit.id}`}>
                      <div className="flex items-center gap-2">
                        {audit.status === "completed" ? (
                          <CheckCircle className="h-4 w-4 text-green-500 shrink-0" />
                        ) : (
                          <XCircle className="h-4 w-4 text-red-500 shrink-0" />
                        )}
                        <div>
                          <p className="text-xs">{new Date(audit.createdAt).toLocaleString()}</p>
                          <p className="text-xs text-muted-foreground">
                            {audit.healthyNodes}H {audit.warningNodes}W {audit.criticalNodes}C | {(audit.findings as any[])?.length || 0} findings
                          </p>
                        </div>
                      </div>
                      <Badge variant={audit.criticalNodes > 0 ? "destructive" : "default"} className="text-xs">
                        {audit.status}
                      </Badge>
                    </div>
                  ))}
                  {(!auditHistory || auditHistory.length === 0) && (
                    <p className="text-sm text-muted-foreground text-center py-4">No audits yet</p>
                  )}
                </div>
              </CardContent>
            </Card>

            <Card data-testid="card-action-history">
              <CardHeader className="pb-2">
                <CardTitle className="text-base flex items-center gap-2">
                  <Activity className="h-4 w-4" />
                  Recent Actions & Transitions
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="space-y-2 max-h-[400px] overflow-y-auto">
                  {actionLoading && <div className="space-y-2">{[1,2,3].map(i => <div key={i} className="h-10 bg-muted animate-pulse rounded-md" />)}</div>}
                  {transitionLog && transitionLog.length > 0 && (
                    <>
                      <p className="text-xs font-medium text-muted-foreground">Pool Transitions</p>
                      {(transitionLog as any[]).slice(0, 10).map((t: any, i: number) => (
                        <div key={`t-${i}`} className="flex items-center gap-2 py-1 text-xs border-b last:border-0" data-testid={`transition-${i}`}>
                          <ArrowRight className="h-3 w-3 text-muted-foreground shrink-0" />
                          <span className="font-medium">{t.nodeId ? `Node ${t.nodeId}` : 'System'}</span>
                          <Badge variant="outline" className="text-xs">{t.from}</Badge>
                          <ArrowRight className="h-3 w-3 shrink-0" />
                          <Badge variant="secondary" className="text-xs">{t.to}</Badge>
                          <span className="text-muted-foreground ml-auto">{t.reason}</span>
                        </div>
                      ))}
                    </>
                  )}
                  {actionHistory?.map((action: any) => (
                    <div key={action.id} className="flex items-start justify-between gap-2 py-1.5 border-b last:border-0 text-sm" data-testid={`action-${action.id}`}>
                      <div>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <Badge variant={action.action.includes("drain") ? "destructive" : action.action === "activate" ? "default" : "secondary"} className="text-xs">
                            {action.action}
                          </Badge>
                          {action.automatedAction && <Badge variant="outline" className="text-xs">Auto</Badge>}
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5">{action.reason}</p>
                        <p className="text-xs text-muted-foreground">{new Date(action.createdAt).toLocaleString()}</p>
                      </div>
                    </div>
                  ))}
                  {(!actionHistory || actionHistory.length === 0) && (!transitionLog || transitionLog.length === 0) && (
                    <p className="text-sm text-muted-foreground text-center py-4">No actions taken yet</p>
                  )}
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
