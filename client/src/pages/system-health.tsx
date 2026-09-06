import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RefreshCw, Server, Flame, Shield, Mail, CheckCircle2, XCircle, AlertTriangle, Rocket, TestTube, Play, Activity, Globe, Database, Languages, TrendingUp, TrendingDown, Gauge, Zap, Clock, BarChart3, ShieldAlert, Wifi } from "lucide-react";
import { useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";

interface SystemStatus {
  status: string;
  message: string;
  activeNodes?: number;
  offlineNodes?: number;
  totalNodes?: number;
  nodes?: Array<{
    id: number;
    name: string;
    warmupDay: number;
    warmupTotalSent?: number;
    sentToday: number;
    dailyLimit: number;
  }>;
  blockedBonusHunters?: number;
  vulnerableBonusHunters?: number;
  pending?: number;
  sent?: number;
  queued?: number;
  sent1h?: number;
  failed1h?: number;
  totalSent?: number;
  totalFailed?: number;
  oldestQueuedMinutes?: number;
}

interface NodeDeliveryInfo {
  id: number;
  name: string;
  type: string;
  host: string | null;
  dbStatus: string;
  deliveryStatus: string;
  statusMessage: string;
  inCooloff: boolean;
  cooloffRemaining: number;
  sent1h: number;
  failed1h: number;
  total1h: number;
  failureRate: number;
  topErrors: Array<{ error: string; count: number }>;
  sentToday: number;
  maxPerDay: number;
}

interface DomainHealthInfo {
  id: number;
  name: string;
  status: string;
  checks: Array<{ check: string; status: string; detail: string }>;
}

interface SystemHealthResponse {
  ready: boolean;
  overallStatus: string;
  timestamp: string;
  systems: {
    nodeRotation: SystemStatus;
    nodeDeliveryHealth: {
      status: string;
      message: string;
      nodes: NodeDeliveryInfo[];
    };
    domainHealth: {
      status: string;
      message: string;
      domains: DomainHealthInfo[];
    };
    warmupSchedule: SystemStatus;
    promotionShield: SystemStatus;
    sendQueue: SystemStatus;
  };
  capacityCheck: {
    daily100k: boolean;
    currentDailyCapacity: number;
  };
}

function StatusIndicator({ status }: { status: string }) {
  if (status === "green") {
    return (
      <div className="flex items-center gap-2">
        <div className="w-4 h-4 rounded-full bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.6)]" />
        <span className="text-green-600 dark:text-green-400 font-medium">PASS</span>
      </div>
    );
  }
  if (status === "yellow") {
    return (
      <div className="flex items-center gap-2">
        <div className="w-4 h-4 rounded-full bg-yellow-500 shadow-[0_0_10px_rgba(234,179,8,0.6)]" />
        <span className="text-yellow-600 dark:text-yellow-400 font-medium">WARNING</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <div className="w-4 h-4 rounded-full bg-red-500 shadow-[0_0_10px_rgba(239,68,68,0.6)]" />
      <span className="text-red-600 dark:text-red-400 font-medium">FAIL</span>
    </div>
  );
}

function StatusCard({ 
  title, 
  icon: Icon, 
  status, 
  message, 
  children 
}: { 
  title: string; 
  icon: React.ElementType; 
  status: string; 
  message: string;
  children?: React.ReactNode;
}) {
  const bgColor = status === "green" ? "bg-green-50 dark:bg-green-950/20" : 
                  status === "yellow" ? "bg-yellow-50 dark:bg-yellow-950/20" : "bg-red-50 dark:bg-red-950/20";

  return (
    <Card className={`${bgColor}`} data-testid={`card-health-${title.toLowerCase().replace(/\s+/g, '-')}`}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
        <CardTitle className="text-lg flex items-center gap-2">
          <Icon className="h-5 w-5" />
          {title}
        </CardTitle>
        <StatusIndicator status={status} />
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground mb-3">{message}</p>
        {children}
      </CardContent>
    </Card>
  );
}

export default function SystemHealthPage() {
  const { data, isLoading, refetch, isFetching } = useQuery<SystemHealthResponse>({
    queryKey: ["/api/system-health"],
    refetchInterval: 30000,
  });

  const overallIcon = data?.overallStatus === "green" ? CheckCircle2 : 
                      data?.overallStatus === "yellow" ? AlertTriangle : XCircle;
  const overallColor = data?.overallStatus === "green" ? "text-green-600 dark:text-green-400" : 
                       data?.overallStatus === "yellow" ? "text-yellow-600 dark:text-yellow-400" : "text-red-600 dark:text-red-400";

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold" data-testid="text-page-title">System Health Dashboard</h1>
          <p className="text-muted-foreground">Pre-flight diagnostics for 100k campaign readiness</p>
        </div>
        <Button 
          onClick={() => refetch()} 
          disabled={isFetching}
          data-testid="button-refresh-health"
        >
          <RefreshCw className={`h-4 w-4 mr-2 ${isFetching ? 'animate-spin' : ''}`} />
          Refresh
        </Button>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <Card key={i} className="animate-pulse">
              <CardHeader className="pb-2">
                <div className="h-6 bg-muted rounded w-1/3" />
              </CardHeader>
              <CardContent>
                <div className="h-4 bg-muted rounded w-2/3" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : data ? (
        <>
          <Card className={`${data.ready ? 'bg-green-50 dark:bg-green-950/20 border-green-500' : 'bg-red-50 dark:bg-red-950/20 border-red-500'}`}>
            <CardContent className="flex items-center justify-between py-4">
              <div className="flex items-center gap-3">
                {(() => {
                  const Icon = overallIcon;
                  return Icon ? <Icon className={`h-8 w-8 ${overallColor}`} /> : null;
                })()}
                <div>
                  <h2 className={`text-xl font-bold ${overallColor}`}>
                    {data.ready ? "SYSTEM READY" : "SYSTEM NOT READY"}
                  </h2>
                  <p className="text-sm text-muted-foreground">
                    Last checked: {new Date(data.timestamp).toLocaleTimeString()}
                  </p>
                </div>
              </div>
              <div className="text-right">
                <p className="text-sm text-muted-foreground">Daily Capacity</p>
                <p className="text-2xl font-bold">{data.capacityCheck.currentDailyCapacity.toLocaleString()}</p>
                <Badge variant={data.capacityCheck.daily100k ? "default" : "secondary"}>
                  {data.capacityCheck.daily100k ? "100k Ready" : "Building Capacity"}
                </Badge>
              </div>
            </CardContent>
          </Card>

          <div className="space-y-4">
            <Card data-testid="card-node-delivery-health">
              <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                <CardTitle className="text-lg flex items-center gap-2">
                  <Wifi className="h-5 w-5" />
                  Node Delivery Health (Live)
                </CardTitle>
                <StatusIndicator status={data.systems.nodeDeliveryHealth?.status || "grey"} />
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground mb-3">{data.systems.nodeDeliveryHealth?.message}</p>
                <div className="space-y-2">
                  {data.systems.nodeDeliveryHealth?.nodes?.map((node) => {
                    const statusColor = node.deliveryStatus === "green" ? "bg-green-500" :
                      node.deliveryStatus === "yellow" ? "bg-yellow-500" :
                      node.deliveryStatus === "red" ? "bg-red-500" : "bg-muted-foreground/40";
                    return (
                      <div key={node.id} className="p-3 rounded-md bg-muted/50 space-y-1" data-testid={`card-node-health-${node.id}`}>
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-2">
                            <div className={`w-2.5 h-2.5 rounded-full ${statusColor}`} />
                            <span className="font-medium text-sm">{node.name}</span>
                            <Badge variant="secondary" className="text-xs">{node.type.toUpperCase()}</Badge>
                            {node.host && <span className="text-xs text-muted-foreground font-mono">{node.host}</span>}
                          </div>
                          <div className="flex items-center gap-3 text-xs">
                            <span className="text-green-600">{node.sent1h} sent</span>
                            <span className="text-red-600">{node.failed1h} failed</span>
                            {node.failureRate > 0 && (
                              <Badge variant={node.failureRate > 50 ? "destructive" : "secondary"} className="text-xs">
                                {node.failureRate}% fail
                              </Badge>
                            )}
                          </div>
                        </div>
                        <p className={`text-xs ${node.deliveryStatus === "red" ? "text-red-600 dark:text-red-400 font-medium" : "text-muted-foreground"}`}>
                          {node.statusMessage}
                        </p>
                        {node.inCooloff && (
                          <p className="text-xs text-yellow-600 dark:text-yellow-400">
                            <Clock className="h-3 w-3 inline mr-1" />
                            Cooloff: {node.cooloffRemaining}s remaining
                          </p>
                        )}
                        {node.topErrors.length > 0 && (
                          <div className="mt-1 space-y-0.5">
                            {node.topErrors.map((err, i) => (
                              <p key={i} className="text-xs text-red-500 dark:text-red-400 font-mono truncate">
                                {err.count}x {err.error.length > 80 ? err.error.slice(0, 80) + '...' : err.error}
                              </p>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>

            <Card data-testid="card-domain-health">
              <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
                <CardTitle className="text-lg flex items-center gap-2">
                  <Globe className="h-5 w-5" />
                  Domain DNS Health
                </CardTitle>
                <StatusIndicator status={data.systems.domainHealth?.status || "grey"} />
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground mb-3">{data.systems.domainHealth?.message}</p>
                <div className="space-y-2">
                  {data.systems.domainHealth?.domains?.map((domain) => (
                    <div key={domain.id} className="p-3 rounded-md bg-muted/50" data-testid={`card-domain-health-${domain.id}`}>
                      <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                        <span className="font-medium text-sm">{domain.name}</span>
                        <StatusIndicator status={domain.status} />
                      </div>
                      <div className="flex gap-3 flex-wrap">
                        {domain.checks.map((check) => (
                          <div key={check.check} className="flex items-center gap-1.5 text-xs">
                            {check.status === "green" ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-green-500" />
                            ) : check.status === "yellow" ? (
                              <AlertTriangle className="h-3.5 w-3.5 text-yellow-500" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 text-red-500" />
                            )}
                            <span className="font-medium">{check.check}</span>
                            <span className="text-muted-foreground">{check.detail}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <StatusCard
                title="IP Rotation Integrity"
                icon={Server}
                status={data.systems.nodeRotation.status}
                message={data.systems.nodeRotation.message}
              >
                <div className="flex gap-4 text-sm flex-wrap">
                  <div>
                    <span className="text-muted-foreground">Active: </span>
                    <span className="font-medium text-green-600">{data.systems.nodeRotation.activeNodes}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Offline: </span>
                    <span className="font-medium text-red-600">{data.systems.nodeRotation.offlineNodes}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">Total: </span>
                    <span className="font-medium">{data.systems.nodeRotation.totalNodes}</span>
                  </div>
                </div>
              </StatusCard>

              <StatusCard
                title="Send Queue Status"
                icon={Mail}
                status={data.systems.sendQueue.status}
                message={data.systems.sendQueue.message}
              >
                <div className="flex gap-4 text-sm flex-wrap">
                  {data.systems.sendQueue.queued !== undefined && (
                    <div>
                      <span className="text-muted-foreground">Queued: </span>
                      <span className="font-medium text-yellow-600">{data.systems.sendQueue.queued?.toLocaleString()}</span>
                    </div>
                  )}
                  {data.systems.sendQueue.sent1h !== undefined && (
                    <div>
                      <span className="text-muted-foreground">Sent (1h): </span>
                      <span className="font-medium text-green-600">{data.systems.sendQueue.sent1h}</span>
                    </div>
                  )}
                  {data.systems.sendQueue.failed1h !== undefined && (
                    <div>
                      <span className="text-muted-foreground">Failed (1h): </span>
                      <span className="font-medium text-red-600">{data.systems.sendQueue.failed1h}</span>
                    </div>
                  )}
                  {(data.systems.sendQueue.oldestQueuedMinutes || 0) > 0 && (
                    <div>
                      <span className="text-muted-foreground">Oldest: </span>
                      <span className="font-medium">{data.systems.sendQueue.oldestQueuedMinutes}min ago</span>
                    </div>
                  )}
                </div>
              </StatusCard>

              <StatusCard
                title="Warmup Compliance"
                icon={Flame}
                status={data.systems.warmupSchedule.status}
                message={data.systems.warmupSchedule.message}
              >
                {data.systems.warmupSchedule.nodes && (
                  <div className="space-y-2">
                    {data.systems.warmupSchedule.nodes.map((node) => (
                      <div key={node.id} className="flex justify-between gap-2 text-sm flex-wrap">
                        <span className="text-muted-foreground">{node.name}</span>
                        <span className="font-mono">
                          {node.sentToday}/{node.dailyLimit} (Step {node.warmupDay})
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </StatusCard>

              <StatusCard
                title="Promotion Shield"
                icon={Shield}
                status={data.systems.promotionShield.status}
                message={data.systems.promotionShield.message}
              >
                <div className="flex gap-4 text-sm flex-wrap">
                  <div>
                    <span className="text-muted-foreground">Blocked: </span>
                    <span className="font-medium text-green-600">{data.systems.promotionShield.blockedBonusHunters}</span>
                  </div>
                  {(data.systems.promotionShield.vulnerableBonusHunters || 0) > 0 && (
                    <div>
                      <span className="text-muted-foreground">Vulnerable: </span>
                      <span className="font-medium text-red-600">{data.systems.promotionShield.vulnerableBonusHunters}</span>
                    </div>
                  )}
                </div>
              </StatusCard>
            </div>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">100k Campaign Checklist</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {[
                  { check: data.systems.nodeDeliveryHealth?.status === "green", label: "All nodes delivering — no IP blocks" },
                  { check: data.systems.domainHealth?.status === "green", label: "All domains DNS verified (SPF/DKIM/DMARC)" },
                  { check: data.systems.nodeRotation.status === "green", label: "IP rotation balanced across all nodes" },
                  { check: data.systems.warmupSchedule.status === "green", label: "All VPS nodes within warmup step limits" },
                  { check: data.systems.promotionShield.status === "green", label: "Bonus hunters blocked from promotions" },
                  { check: data.systems.sendQueue.status === "green", label: "Queue processing normally" },
                  { check: (data.systems.nodeRotation.activeNodes || 0) >= 3, label: "At least 3 active sending nodes" },
                  { check: data.capacityCheck.currentDailyCapacity >= 1000, label: "Minimum 1,000 daily capacity" },
                ].map((item, i) => (
                  <div key={i} className="flex items-center gap-2">
                    {item.check ? (
                      <CheckCircle2 className="h-4 w-4 text-green-600" />
                    ) : (
                      <XCircle className="h-4 w-4 text-red-600" />
                    )}
                    <span className={item.check ? "text-foreground" : "text-muted-foreground"}>
                      {item.label}
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          <DeliverabilityDashboard />

          <AutoPilotSection systemReady={data.ready} />
          
          <DailyAuditSection />
        </>
      ) : (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            Failed to load system health data. Please try again.
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function AutoPilotSection({ systemReady }: { systemReady: boolean }) {
  const { toast } = useToast();
  const [selectedCampaign, setSelectedCampaign] = useState<string>("");
  const [testEmails, setTestEmails] = useState<string>("");

  const { data: campaigns } = useQuery<Array<{ id: number; name: string; status: string }>>({
    queryKey: ["/api/campaigns"],
  });

  const { data: preflightData, refetch: refetchPreflight } = useQuery({
    queryKey: ["/api/autopilot/preflight", selectedCampaign],
    enabled: !!selectedCampaign,
  });

  const pilotRunMutation = useMutation({
    mutationFn: async ({ campaignId, emails }: { campaignId: number; emails: string[] }) => {
      return apiRequest("POST", `/api/campaigns/${campaignId}/pilot-run`, { testEmails: emails });
    },
    onSuccess: () => {
      toast({
        title: "Pilot Run Started",
        description: "Test emails are being sent. Check the Events page for results.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/campaigns"] });
    },
    onError: (error: Error) => {
      toast({
        title: "Pilot Run Failed",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const handlePilotRun = () => {
    if (!selectedCampaign) return;
    const emails = testEmails.split(",").map(e => e.trim()).filter(e => e.includes("@"));
    if (emails.length === 0) {
      toast({
        title: "No Valid Emails",
        description: "Please enter comma-separated email addresses for the pilot run.",
        variant: "destructive",
      });
      return;
    }
    if (emails.length > 10) {
      toast({
        title: "Too Many Emails",
        description: "Maximum 10 test emails allowed for pilot run.",
        variant: "destructive",
      });
      return;
    }
    pilotRunMutation.mutate({ campaignId: parseInt(selectedCampaign), emails });
  };

  const draftCampaigns = campaigns?.filter(c => c.status === "draft") || [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-lg flex items-center gap-2">
          <Rocket className="h-5 w-5" />
          Auto-Pilot Campaign Launch
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className={`p-4 rounded-md ${systemReady ? 'bg-green-50 dark:bg-green-950/20 border border-green-500' : 'bg-red-50 dark:bg-red-950/20 border border-red-500'}`}>
          <div className="flex items-center gap-2">
            {systemReady ? (
              <>
                <CheckCircle2 className="h-5 w-5 text-green-600" />
                <span className="font-medium text-green-700 dark:text-green-400">System Ready - Safe to Send</span>
              </>
            ) : (
              <>
                <XCircle className="h-5 w-5 text-red-600" />
                <span className="font-medium text-red-700 dark:text-red-400">System Not Ready - Fix Issues First</span>
              </>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label>Select Campaign</Label>
            <Select value={selectedCampaign} onValueChange={(v) => { setSelectedCampaign(v); }}>
              <SelectTrigger data-testid="select-campaign">
                <SelectValue placeholder="Choose a campaign..." />
              </SelectTrigger>
              <SelectContent>
                {draftCampaigns.map((c) => (
                  <SelectItem key={c.id} value={String(c.id)}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label>Test Emails (comma-separated, max 10)</Label>
            <Input
              placeholder="test1@example.com, test2@example.com"
              value={testEmails}
              onChange={(e) => setTestEmails(e.target.value)}
              data-testid="input-test-emails"
            />
          </div>
        </div>

        {selectedCampaign && (preflightData as { canSend?: boolean })?.canSend !== undefined && (
          <div className="p-4 rounded-md bg-muted">
            <h4 className="font-medium mb-2">Preflight Check Results</h4>
            <div className="space-y-1 text-sm">
              {Object.entries((preflightData as { checks?: Record<string, { passed: boolean; message: string }> })?.checks || {}).map(([key, check]) => (
                <div key={key} className="flex items-center gap-2">
                  {check.passed ? (
                    <CheckCircle2 className="h-4 w-4 text-green-600" />
                  ) : (
                    <XCircle className="h-4 w-4 text-red-600" />
                  )}
                  <span>{check.message}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex gap-2">
          <Button
            variant="outline"
            onClick={() => refetchPreflight()}
            disabled={!selectedCampaign}
            data-testid="button-run-preflight"
          >
            <TestTube className="h-4 w-4 mr-2" />
            Run Preflight Check
          </Button>

          <Button
            onClick={handlePilotRun}
            disabled={!systemReady || !selectedCampaign || !testEmails || pilotRunMutation.isPending}
            data-testid="button-pilot-run"
          >
            <Play className="h-4 w-4 mr-2" />
            {pilotRunMutation.isPending ? "Starting..." : "Start Pilot Run (10 emails max)"}
          </Button>
        </div>

        <p className="text-sm text-muted-foreground">
          The "Start Campaign" button is disabled until all system health checks pass. 
          Use Pilot Run to test with up to 10 emails before full deployment.
        </p>
      </CardContent>
    </Card>
  );
}

interface DailyAuditCheck {
  name: string;
  status: "pass" | "fail" | "warning";
  message: string;
  details?: string;
  duration?: number;
}

interface DailyAuditReport {
  timestamp: string;
  overallStatus: "healthy" | "warning" | "critical";
  checks: DailyAuditCheck[];
  summary: { total: number; passed: number; warnings: number; failed: number };
  brandStats: { total: number; assetsOnline: number; assetsOffline: string[] };
  languageStats: { total: number; valid: number; invalid: string[] };
  unsubscribeStats: { last24Hours: number; byBrand: { brandName: string; count: number }[] };
  renderTest?: {
    success: boolean;
    brand: string;
    language: string;
    rawTagsFound: string[];
    imageVerified: boolean;
    ctaVerified: boolean;
  };
}

function DailyAuditSection() {
  const [testBrandId, setTestBrandId] = useState<string>("all");
  const [testLanguage, setTestLanguage] = useState("pt_BR");

  const { data: brands } = useQuery<Array<{ id: number; name: string }>>({
    queryKey: ["/api/brands"],
  });

  const { data: auditReport, isLoading, refetch, isFetching } = useQuery<DailyAuditReport>({
    queryKey: ["/api/daily-audit", testBrandId, testLanguage],
    queryFn: async () => {
      const params = new URLSearchParams();
      if (testBrandId && testBrandId !== "all") params.set("brandId", testBrandId);
      if (testLanguage) params.set("language", testLanguage);
      const res = await fetch(`/api/daily-audit?${params}`);
      if (!res.ok) throw new Error("Failed to fetch audit");
      return res.json();
    },
    refetchInterval: 5 * 60 * 1000,
  });

  const statusColors = {
    healthy: "border-l-green-500 bg-green-50 dark:bg-green-950/20",
    warning: "border-l-yellow-500 bg-yellow-50 dark:bg-yellow-950/20",
    critical: "border-l-red-500 bg-red-50 dark:bg-red-950/20",
  };

  const checkStatusIcon = (status: string) => {
    if (status === "pass") return <CheckCircle2 className="h-4 w-4 text-green-500" />;
    if (status === "warning") return <AlertTriangle className="h-4 w-4 text-yellow-500" />;
    return <XCircle className="h-4 w-4 text-red-500" />;
  };

  const LANGUAGES = [
    { code: "en", name: "English" },
    { code: "pt_BR", name: "Portuguese (BR)" },
    { code: "es", name: "Spanish" },
    { code: "de", name: "German" },
    { code: "fr", name: "French" },
    { code: "uk", name: "Ukrainian" },
  ];

  return (
    <Card className="border-l-4 border-l-blue-500" data-testid="card-daily-audit">
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
        <CardTitle className="text-lg flex items-center gap-2">
          <Activity className="h-5 w-5" />
          Daily Engine Audit
        </CardTitle>
        <div className="flex items-center gap-2">
          <Select value={testBrandId} onValueChange={setTestBrandId}>
            <SelectTrigger className="w-32 h-8 text-xs" data-testid="select-audit-brand">
              <SelectValue placeholder="Brand" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              {brands?.map((b) => (
                <SelectItem key={b.id} value={b.id.toString()}>{b.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={testLanguage} onValueChange={setTestLanguage}>
            <SelectTrigger className="w-32 h-8 text-xs" data-testid="select-audit-language">
              <SelectValue placeholder="Language" />
            </SelectTrigger>
            <SelectContent>
              {LANGUAGES.map((l) => (
                <SelectItem key={l.code} value={l.code}>{l.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button size="sm" variant="outline" onClick={() => refetch()} disabled={isFetching} data-testid="button-run-audit">
            <RefreshCw className={`h-3 w-3 mr-1 ${isFetching ? "animate-spin" : ""}`} />
            Audit
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {isLoading ? (
          <div className="animate-pulse space-y-2">
            {[1, 2, 3, 4].map((i) => (
              <div key={i} className="h-8 bg-muted rounded" />
            ))}
          </div>
        ) : auditReport ? (
          <div className="space-y-4">
            <div className={`p-3 rounded-lg border-l-4 ${statusColors[auditReport.overallStatus]}`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {auditReport.overallStatus === "healthy" ? (
                    <Rocket className="h-5 w-5 text-green-600" />
                  ) : auditReport.overallStatus === "warning" ? (
                    <AlertTriangle className="h-5 w-5 text-yellow-600" />
                  ) : (
                    <XCircle className="h-5 w-5 text-red-600" />
                  )}
                  <span className="font-semibold" data-testid="text-audit-status">
                    {auditReport.overallStatus === "healthy" 
                      ? "ALL SYSTEMS GO" 
                      : auditReport.overallStatus === "warning" 
                      ? "REVIEW REQUIRED" 
                      : "CRITICAL ISSUES"}
                  </span>
                </div>
                <span className="text-sm text-muted-foreground">
                  {auditReport.summary.passed}/{auditReport.summary.total} checks passed
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                <Globe className="h-4 w-4 text-blue-500" />
                <span>{auditReport.brandStats.total} Brands</span>
              </div>
              <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                <Languages className="h-4 w-4 text-purple-500" />
                <span>{auditReport.languageStats.valid} Translations</span>
              </div>
              <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                <Database className="h-4 w-4 text-green-500" />
                <span>DB Connected</span>
              </div>
              <div className="flex items-center gap-2 p-2 bg-muted/50 rounded">
                <Shield className="h-4 w-4 text-orange-500" />
                <span>{auditReport.unsubscribeStats.last24Hours} Unsubs (24h)</span>
              </div>
            </div>

            <div className="space-y-2">
              {auditReport.checks.map((check, i) => (
                <div key={i} className="flex items-center gap-3 p-2 rounded bg-muted/30" data-testid={`check-item-${i}`}>
                  {checkStatusIcon(check.status)}
                  <div className="flex-1 min-w-0">
                    <span className="font-medium text-sm">{check.name}</span>
                    <span className="text-xs text-muted-foreground ml-2">{check.message}</span>
                  </div>
                  {check.duration && (
                    <span className="text-xs text-muted-foreground">{check.duration}ms</span>
                  )}
                </div>
              ))}
            </div>

            {auditReport.renderTest && !auditReport.renderTest.success && (
              <div className="p-3 rounded bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800">
                <p className="text-sm font-medium text-red-700 dark:text-red-300 mb-2">
                  Raw tags detected in {auditReport.renderTest.brand} ({auditReport.renderTest.language}):
                </p>
                <div className="flex flex-wrap gap-1">
                  {auditReport.renderTest.rawTagsFound.slice(0, 5).map((tag, i) => (
                    <code key={i} className="text-xs bg-red-100 dark:bg-red-900 text-red-800 dark:text-red-200 px-1 rounded">
                      {tag}
                    </code>
                  ))}
                  {auditReport.renderTest.rawTagsFound.length > 5 && (
                    <span className="text-xs text-red-600">+{auditReport.renderTest.rawTagsFound.length - 5} more</span>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground text-center py-4">
            Click "Audit" to run engine health checks
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function RateGauge({ label, value, threshold, unit }: { label: string; value: number; threshold: number; unit: string }) {
  const pct = Math.min((value / threshold) * 100, 100);
  const isHealthy = value <= threshold;
  const color = isHealthy ? "bg-green-500" : value <= threshold * 1.5 ? "bg-yellow-500" : "bg-red-500";

  return (
    <div className="space-y-1" data-testid={`gauge-${label.toLowerCase().replace(/\s+/g, '-')}`}>
      <div className="flex items-center justify-between text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className={`font-mono font-medium ${isHealthy ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
          {value.toFixed(3)}{unit}
        </span>
      </div>
      <div className="h-2 bg-muted rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all duration-500 ${color}`} style={{ width: `${pct}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">Threshold: {threshold}{unit}</p>
    </div>
  );
}

function DeliverabilityDashboard() {
  const { data: report, isLoading: reportLoading, refetch: refetchReport, isFetching: reportFetching } = useQuery<any>({
    queryKey: ["/api/deliverability/report"],
    refetchInterval: 30000,
  });

  const { data: ispData, isLoading: ispLoading } = useQuery<any>({
    queryKey: ["/api/deliverability/isp-stats"],
    refetchInterval: 5000,
  });

  const { data: bounceData, isLoading: bounceLoading } = useQuery<any>({
    queryKey: ["/api/deliverability/bounce-stats"],
    refetchInterval: 30000,
  });

  const healthColor = report?.overallHealth === "healthy" ? "border-l-green-500 bg-green-50 dark:bg-green-950/20"
    : report?.overallHealth === "warning" ? "border-l-yellow-500 bg-yellow-50 dark:bg-yellow-950/20"
    : "border-l-red-500 bg-red-50 dark:bg-red-950/20";

  return (
    <Card className="border-l-4 border-l-blue-500" data-testid="card-deliverability-dashboard">
      <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
        <CardTitle className="text-lg flex items-center gap-2">
          <BarChart3 className="h-5 w-5" />
          Deliverability Intelligence
        </CardTitle>
        <Button size="sm" variant="outline" onClick={() => refetchReport()} disabled={reportFetching} data-testid="button-refresh-deliverability">
          <RefreshCw className={`h-3 w-3 mr-1 ${reportFetching ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </CardHeader>
      <CardContent>
        {reportLoading ? (
          <div className="animate-pulse space-y-4">
            {[1, 2, 3].map((i) => <div key={i} className="h-20 bg-muted rounded" />)}
          </div>
        ) : (
          <Tabs defaultValue="overview" className="space-y-4">
            <TabsList data-testid="tabs-deliverability">
              <TabsTrigger value="overview" data-testid="tab-overview">Overview</TabsTrigger>
              <TabsTrigger value="isp" data-testid="tab-isp">ISP Breakdown</TabsTrigger>
              <TabsTrigger value="bounces" data-testid="tab-bounces">Bounce Analysis</TabsTrigger>
              <TabsTrigger value="throttle" data-testid="tab-throttle">Throttle Events</TabsTrigger>
              <TabsTrigger value="connections" data-testid="tab-connections">Connections</TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-4">
              {report && (
                <>
                  <div className={`p-4 rounded-lg border-l-4 ${healthColor}`}>
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2">
                        {report.overallHealth === "healthy" ? <CheckCircle2 className="h-5 w-5 text-green-600" />
                          : report.overallHealth === "warning" ? <AlertTriangle className="h-5 w-5 text-yellow-600" />
                          : <XCircle className="h-5 w-5 text-red-600" />}
                        <span className="font-semibold" data-testid="text-delivery-health">
                          {report.overallHealth === "healthy" ? "DELIVERY HEALTH: OPTIMAL" : report.overallHealth === "warning" ? "DELIVERY HEALTH: WARNING" : "DELIVERY HEALTH: CRITICAL"}
                        </span>
                      </div>
                      <div className="flex gap-4 text-sm flex-wrap">
                        <div data-testid="text-sent-today">
                          <span className="text-muted-foreground">Sent Today: </span>
                          <span className="font-mono font-medium">{(report.totalSentToday || 0).toLocaleString()}</span>
                        </div>
                        <div data-testid="text-capacity">
                          <span className="text-muted-foreground">Capacity: </span>
                          <span className="font-mono font-medium">{(report.totalCapacity || 0).toLocaleString()}</span>
                        </div>
                        <div data-testid="text-utilization">
                          <span className="text-muted-foreground">Utilization: </span>
                          <span className="font-mono font-medium">{Math.round((report.utilizationPct || 0) * 100)}%</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
                    <RateGauge label="Bounce Rate" value={(report.bounceMetrics?.totalBounceRate || 0) * 100} threshold={2} unit="%" />
                    <RateGauge label="Hard Bounce" value={(report.bounceMetrics?.hardBounceRate || 0) * 100} threshold={0.5} unit="%" />
                    <RateGauge label="Soft Bounce" value={(report.bounceMetrics?.softBounceRate || 0) * 100} threshold={1.5} unit="%" />
                    <RateGauge label="Spam Block" value={(report.bounceMetrics?.spamBlockRate || 0) * 100} threshold={0.1} unit="%" />
                  </div>

                  {report.bounceMetrics?.warnings?.length > 0 && (
                    <div className="p-3 rounded-lg bg-yellow-50 dark:bg-yellow-950/20 border border-yellow-300 dark:border-yellow-700">
                      <div className="flex items-center gap-2 mb-2">
                        <AlertTriangle className="h-4 w-4 text-yellow-600" />
                        <span className="font-medium text-yellow-700 dark:text-yellow-400">Active Warnings</span>
                      </div>
                      <ul className="space-y-1 text-sm text-yellow-700 dark:text-yellow-400">
                        {report.bounceMetrics.warnings.map((w: string, i: number) => (
                          <li key={i}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {report.activeAlerts?.length > 0 && (
                    <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/20 border border-red-300 dark:border-red-700">
                      <div className="flex items-center gap-2 mb-2">
                        <ShieldAlert className="h-4 w-4 text-red-600" />
                        <span className="font-medium text-red-700 dark:text-red-400">Active Alerts</span>
                      </div>
                      <ul className="space-y-1 text-sm text-red-700 dark:text-red-400">
                        {report.activeAlerts.map((a: string, i: number) => (
                          <li key={i}>{a}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {report.nodeSnapshots?.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="font-medium text-sm text-muted-foreground">Node Health Summary</h4>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                        {report.nodeSnapshots.map((node: any) => (
                          <div key={node.nodeId} className="p-3 rounded-lg bg-muted/50 flex items-center justify-between gap-2 flex-wrap" data-testid={`node-health-${node.nodeId}`}>
                            <div className="flex items-center gap-2">
                              <Wifi className={`h-4 w-4 ${node.overallHealth === 'healthy' ? 'text-green-500' : node.overallHealth === 'warning' ? 'text-yellow-500' : 'text-red-500'}`} />
                              <span className="font-medium text-sm">{node.nodeName || `Node ${node.nodeId}`}</span>
                            </div>
                            <div className="flex gap-3 text-xs text-muted-foreground flex-wrap">
                              <span>Sent: {node.sentToday}/{node.dailyLimit}</span>
                              {node.avgRttMs != null && node.avgRttMs > 0 && <span>RTT: {Math.round(node.avgRttMs)}ms</span>}
                              {node.connectionErrors > 0 && <span className="text-red-500">Errors: {node.connectionErrors}</span>}
                              {node.blacklistHits?.length > 0 && <Badge variant="destructive" className="text-xs">Blacklisted ({node.blacklistHits.length})</Badge>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </TabsContent>

            <TabsContent value="isp" className="space-y-4">
              {ispLoading ? (
                <div className="animate-pulse space-y-2">
                  {[1, 2, 3].map((i) => <div key={i} className="h-12 bg-muted rounded" />)}
                </div>
              ) : ispData?.stats && Object.keys(ispData.stats).length > 0 ? (
                <div className="space-y-3">
                  {Object.entries(ispData.stats).map(([key, stat]: [string, any]) => (
                    <div key={key} className="p-3 rounded-lg bg-muted/50" data-testid={`isp-stat-${key}`}>
                      <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
                        <div className="flex items-center gap-2">
                          <Globe className="h-4 w-4 text-muted-foreground" />
                          <span className="font-medium text-sm">{stat.isp || key}</span>
                          <Badge variant={stat.throttled ? "destructive" : "secondary"} className="text-xs">
                            {stat.throttled ? "Throttled" : "OK"}
                          </Badge>
                        </div>
                        <div className="flex gap-3 text-xs text-muted-foreground flex-wrap">
                          <span>Hourly: {stat.hourlyCount || 0}/{stat.hourlyLimit || '-'}</span>
                          <span>Daily: {stat.dailyCount || 0}/{stat.dailyLimit || '-'}</span>
                        </div>
                      </div>
                      <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${stat.throttled ? 'bg-red-500' : (stat.hourlyCount / (stat.hourlyLimit || 1)) > 0.8 ? 'bg-yellow-500' : 'bg-green-500'}`}
                          style={{ width: `${Math.min(((stat.hourlyCount || 0) / (stat.hourlyLimit || 1)) * 100, 100)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">No ISP data available yet. Sending activity will populate this view.</p>
              )}
            </TabsContent>

            <TabsContent value="bounces" className="space-y-4">
              {bounceLoading ? (
                <div className="animate-pulse space-y-2">
                  {[1, 2, 3].map((i) => <div key={i} className="h-12 bg-muted rounded" />)}
                </div>
              ) : bounceData ? (
                <div className="space-y-4">
                  {bounceData.rateAnalysis && (
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      <div className="p-3 rounded-lg bg-muted/50 text-center" data-testid="bounce-total-rate">
                        <p className="text-xs text-muted-foreground">Total Bounce</p>
                        <p className={`text-lg font-mono font-bold ${bounceData.rateAnalysis.isHealthy ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                          {(bounceData.rateAnalysis.totalBounceRate * 100).toFixed(2)}%
                        </p>
                      </div>
                      <div className="p-3 rounded-lg bg-muted/50 text-center" data-testid="bounce-hard-rate">
                        <p className="text-xs text-muted-foreground">Hard Bounce</p>
                        <p className="text-lg font-mono font-bold">{(bounceData.rateAnalysis.hardBounceRate * 100).toFixed(2)}%</p>
                      </div>
                      <div className="p-3 rounded-lg bg-muted/50 text-center" data-testid="bounce-soft-rate">
                        <p className="text-xs text-muted-foreground">Soft Bounce</p>
                        <p className="text-lg font-mono font-bold">{(bounceData.rateAnalysis.softBounceRate * 100).toFixed(2)}%</p>
                      </div>
                      <div className="p-3 rounded-lg bg-muted/50 text-center" data-testid="bounce-spam-rate">
                        <p className="text-xs text-muted-foreground">Spam Block</p>
                        <p className={`text-lg font-mono font-bold ${bounceData.rateAnalysis.spamBlockRate > 0.001 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}>
                          {(bounceData.rateAnalysis.spamBlockRate * 100).toFixed(3)}%
                        </p>
                      </div>
                    </div>
                  )}

                  {bounceData.byCategory && Object.keys(bounceData.byCategory).length > 0 && (
                    <div className="space-y-2">
                      <h4 className="font-medium text-sm text-muted-foreground">Bounce Categories</h4>
                      {Object.entries(bounceData.byCategory).map(([category, count]: [string, any]) => (
                        <div key={category} className="flex items-center justify-between p-2 rounded bg-muted/30" data-testid={`bounce-category-${category}`}>
                          <div className="flex items-center gap-2">
                            {category === "hard_bounce" || category === "spam_block" ? (
                              <XCircle className="h-3 w-3 text-red-500" />
                            ) : category === "soft_bounce" || category === "mailbox_full" ? (
                              <AlertTriangle className="h-3 w-3 text-yellow-500" />
                            ) : (
                              <Clock className="h-3 w-3 text-muted-foreground" />
                            )}
                            <span className="text-sm">{category.replace(/_/g, ' ').replace(/\b\w/g, (l: string) => l.toUpperCase())}</span>
                          </div>
                          <Badge variant="secondary" className="font-mono">{count}</Badge>
                        </div>
                      ))}
                    </div>
                  )}

                  {bounceData.recentBounces?.length > 0 && (
                    <div className="space-y-2">
                      <h4 className="font-medium text-sm text-muted-foreground">Recent Bounces</h4>
                      <div className="max-h-48 overflow-y-auto space-y-1">
                        {bounceData.recentBounces.slice(0, 20).map((b: any, i: number) => (
                          <div key={i} className="flex items-center justify-between text-xs p-2 rounded bg-muted/30 gap-2 flex-wrap">
                            <span className="font-mono text-muted-foreground">{b.email}</span>
                            <div className="flex items-center gap-2">
                              <Badge variant={b.category === "hard_bounce" ? "destructive" : "secondary"} className="text-xs">{b.category}</Badge>
                              <span className="text-muted-foreground">{b.code}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">No bounce data available.</p>
              )}
            </TabsContent>

            <TabsContent value="throttle" className="space-y-4">
              {ispData?.throttleLog?.length > 0 ? (
                <div className="space-y-2">
                  <h4 className="font-medium text-sm text-muted-foreground">Recent Throttle Events</h4>
                  <div className="max-h-64 overflow-y-auto space-y-1">
                    {ispData.throttleLog.map((event: any, i: number) => (
                      <div key={i} className="flex items-center justify-between text-xs p-2 rounded bg-muted/30 gap-2 flex-wrap" data-testid={`throttle-event-${i}`}>
                        <div className="flex items-center gap-2">
                          <Zap className="h-3 w-3 text-yellow-500" />
                          <span className="font-mono">{event.isp || 'unknown'}</span>
                          <span className="text-muted-foreground">Node {event.nodeId}</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant="secondary" className="text-xs font-mono">{event.code}</Badge>
                          <span className="text-muted-foreground">{event.timestamp ? new Date(event.timestamp).toLocaleTimeString() : ''}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">No throttle events recorded. This is good - your sending rates are within ISP limits.</p>
              )}
            </TabsContent>

            <TabsContent value="connections" className="space-y-4">
              {ispData?.connections && Object.keys(ispData.connections).length > 0 ? (
                <div className="space-y-3">
                  <h4 className="font-medium text-sm text-muted-foreground">Active Concurrent Connections per ISP</h4>
                  <div className="space-y-2">
                    {Object.entries(ispData.connections).map(([key, conn]: [string, any]) => (
                      <div key={key} className="flex items-center justify-between p-3 rounded bg-muted/30 gap-2 flex-wrap" data-testid={`connection-${key}`}>
                        <div className="flex items-center gap-2">
                          <div className={`h-2 w-2 rounded-full ${conn.active > 0 ? 'bg-green-500 animate-pulse' : 'bg-muted-foreground/30'}`} />
                          <span className="font-mono text-sm capitalize">{conn.isp || key}</span>
                          <Badge variant="secondary" className="text-xs">Node {conn.nodeId || key.split(':')[0]}</Badge>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-sm font-medium">{conn.active} / {conn.max}</span>
                          <div className="w-24 h-2 bg-muted rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-all duration-300 ${conn.active >= conn.max ? 'bg-red-500' : conn.active > conn.max * 0.7 ? 'bg-yellow-500' : 'bg-green-500'}`}
                              style={{ width: `${Math.min(100, (conn.active / conn.max) * 100)}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground text-center py-4">No active connections. Connections are tracked during email sending.</p>
              )}
            </TabsContent>
          </Tabs>
        )}
      </CardContent>
    </Card>
  );
}
