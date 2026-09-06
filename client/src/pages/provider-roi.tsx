import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { TrendingUp, DollarSign, Mail, MousePointerClick, Eye, Zap, BarChart3, RefreshCw, Timer, Play } from "lucide-react";

interface AutoOptStatus {
  running: boolean;
  lastRun: string | null;
  lastWeights: Record<string, number> | null;
  intervalHours: number;
}

interface ProviderStats {
  providerType: string;
  totalSent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  failed: number;
  openRate: number;
  clickRate: number;
  deliveryRate: number;
  costPer1000: number;
  roiScore: number;
  weight: number;
}

interface ROIConfig {
  deliverabilityWeight: number;
  openRateWeight: number;
  clickRateWeight: number;
  costWeight: number;
  minWeightFloor: number;
  maxWeightCeiling: number;
  learningPeriodSends: number;
}

interface ROIDashboard {
  providers: ProviderStats[];
  optimalWeights: { ses: number; mailgun: number; smtp: number; sendgrid: number };
  config: ROIConfig;
  costs: Record<string, number>;
  formula: string;
}

const PROVIDER_COLORS: Record<string, string> = {
  smtp: "bg-blue-500",
  ses: "bg-orange-500",
  mailgun: "bg-red-500",
  sendgrid: "bg-indigo-500",
};

const PROVIDER_LABELS: Record<string, string> = {
  smtp: "OVH SMTP",
  ses: "AWS SES",
  mailgun: "Mailgun",
  sendgrid: "SendGrid",
};

function ScoreBar({ value, max, color }: { value: number; max: number; color: string }) {
  const pct = Math.min(100, Math.max(0, (value / max) * 100));
  return (
    <div className="w-full bg-muted rounded-md h-2 overflow-hidden" data-testid="bar-score">
      <div className={`h-full rounded-md ${color}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export default function ProviderROIPage() {
  const { toast } = useToast();

  const { data, isLoading, refetch } = useQuery<ROIDashboard>({
    queryKey: ["/api/provider-roi"],
    refetchInterval: 30000,
  });

  const { data: autoStatus } = useQuery<AutoOptStatus>({
    queryKey: ["/api/provider-roi/auto-status"],
    refetchInterval: 60000,
  });

  const applyWeightsMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/provider-roi/apply-weights"),
    onSuccess: async (response) => {
      const result = await response.json();
      toast({ title: "Weights Applied", description: result.message });
      queryClient.invalidateQueries({ queryKey: ["/api/provider-roi"] });
      queryClient.invalidateQueries({ queryKey: ["/api/provider-roi/auto-status"] });
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to apply weights", variant: "destructive" });
    },
  });

  const autoOptimizeMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/provider-roi/auto-optimize-now"),
    onSuccess: async (response) => {
      const result = await response.json();
      toast({ title: "Auto-Optimization Complete", description: result.message });
      queryClient.invalidateQueries({ queryKey: ["/api/provider-roi"] });
      queryClient.invalidateQueries({ queryKey: ["/api/provider-roi/auto-status"] });
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to run auto-optimization", variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="p-6 space-y-4">
        <div className="h-8 bg-muted rounded-md animate-pulse w-64" />
        <div className="grid grid-cols-3 gap-4">
          {[1, 2, 3].map(i => <div key={i} className="h-48 bg-muted rounded-md animate-pulse" />)}
        </div>
      </div>
    );
  }

  if (!data) return <div className="p-6">No data available</div>;

  const sorted = [...data.providers].sort((a, b) => b.roiScore - a.roiScore);

  return (
    <div className="p-6 space-y-6 max-w-7xl mx-auto">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold" data-testid="text-page-title">Provider ROI Optimizer</h1>
          <p className="text-muted-foreground text-sm mt-1">
            Smart routing that balances open rates + delivery + cost
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Button variant="outline" size="sm" onClick={() => refetch()} data-testid="button-refresh-roi">
            <RefreshCw className="w-4 h-4 mr-1" /> Refresh
          </Button>
          <Button
            onClick={() => applyWeightsMutation.mutate()}
            disabled={applyWeightsMutation.isPending}
            data-testid="button-apply-weights"
          >
            <Zap className="w-4 h-4 mr-1" />
            {applyWeightsMutation.isPending ? "Applying..." : "Apply Optimal Weights"}
          </Button>
        </div>
      </div>

      {autoStatus && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
            <CardTitle className="text-sm font-medium">Auto-Optimization Engine</CardTitle>
            <Timer className="w-4 h-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="flex items-center gap-3 flex-wrap">
                <Badge variant={autoStatus.running ? "default" : "secondary"} data-testid="badge-auto-status">
                  {autoStatus.running ? "Active" : "Inactive"}
                </Badge>
                <span className="text-sm text-muted-foreground" data-testid="text-auto-interval">
                  Every {autoStatus.intervalHours}h
                </span>
                {autoStatus.lastRun && (
                  <span className="text-sm text-muted-foreground" data-testid="text-auto-last-run">
                    Last: {new Date(autoStatus.lastRun).toLocaleString()}
                  </span>
                )}
                {autoStatus.lastWeights && (
                  <span className="text-xs text-muted-foreground" data-testid="text-auto-weights">
                    SMTP:{autoStatus.lastWeights.smtp} SES:{autoStatus.lastWeights.ses} MG:{autoStatus.lastWeights.mailgun}
                  </span>
                )}
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => autoOptimizeMutation.mutate()}
                disabled={autoOptimizeMutation.isPending}
                data-testid="button-auto-optimize-now"
              >
                <Play className="w-4 h-4 mr-1" />
                {autoOptimizeMutation.isPending ? "Running..." : "Run Now"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
          <CardTitle className="text-sm font-medium">ROI Formula</CardTitle>
          <BarChart3 className="w-4 h-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <code className="text-xs text-muted-foreground block bg-muted p-3 rounded-md" data-testid="text-formula">
            {data.formula}
          </code>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3">
            <div className="text-center">
              <div className="text-lg font-bold">{(data.config.openRateWeight * 100).toFixed(0)}%</div>
              <div className="text-xs text-muted-foreground">Open Rate Weight</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold">{(data.config.deliverabilityWeight * 100).toFixed(0)}%</div>
              <div className="text-xs text-muted-foreground">Deliverability Weight</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold">{(data.config.costWeight * 100).toFixed(0)}%</div>
              <div className="text-xs text-muted-foreground">Cost Weight</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-bold">{(data.config.clickRateWeight * 100).toFixed(0)}%</div>
              <div className="text-xs text-muted-foreground">Click Rate Weight</div>
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {sorted.map((provider) => (
          <Card key={provider.providerType} data-testid={`card-provider-${provider.providerType}`}>
            <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
              <div className="flex items-center gap-2 flex-wrap">
                <div className={`w-3 h-3 rounded-full ${PROVIDER_COLORS[provider.providerType]}`} />
                <CardTitle className="text-base">{PROVIDER_LABELS[provider.providerType] || provider.providerType}</CardTitle>
              </div>
              <Badge variant={provider.roiScore > 0.6 ? "default" : provider.roiScore > 0.3 ? "secondary" : "outline"}>
                ROI: {(provider.roiScore * 100).toFixed(0)}
              </Badge>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Eye className="w-3 h-3" /> Open Rate
                  </div>
                  <div className="text-xl font-bold" data-testid={`text-open-rate-${provider.providerType}`}>
                    {provider.openRate}%
                  </div>
                  <ScoreBar value={provider.openRate} max={40} color="bg-green-500" />
                </div>
                <div>
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <MousePointerClick className="w-3 h-3" /> Click Rate
                  </div>
                  <div className="text-xl font-bold" data-testid={`text-click-rate-${provider.providerType}`}>
                    {provider.clickRate}%
                  </div>
                  <ScoreBar value={provider.clickRate} max={10} color="bg-blue-500" />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <Mail className="w-3 h-3" /> Delivery Rate
                  </div>
                  <div className="text-lg font-semibold">{provider.deliveryRate}%</div>
                  <ScoreBar value={provider.deliveryRate} max={100} color="bg-emerald-500" />
                </div>
                <div>
                  <div className="flex items-center gap-1 text-xs text-muted-foreground">
                    <DollarSign className="w-3 h-3" /> Cost/1K
                  </div>
                  <div className="text-lg font-semibold">${provider.costPer1000.toFixed(2)}</div>
                  <ScoreBar value={1 - provider.costPer1000} max={1} color="bg-amber-500" />
                </div>
              </div>

              <div className="border-t pt-3 space-y-2">
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Emails Sent</span>
                  <span className="font-medium">{provider.totalSent.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Opens</span>
                  <span className="font-medium">{provider.opened.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Clicks</span>
                  <span className="font-medium">{provider.clicked.toLocaleString()}</span>
                </div>
                <div className="flex justify-between text-xs">
                  <span className="text-muted-foreground">Bounced</span>
                  <span className="font-medium">{provider.bounced.toLocaleString()}</span>
                </div>
              </div>

              <div className="border-t pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">Routing Weight</span>
                  <div className="flex items-center gap-2">
                    <div className="w-24">
                      <ScoreBar value={provider.weight} max={80} color={PROVIDER_COLORS[provider.providerType]} />
                    </div>
                    <span className="text-sm font-bold" data-testid={`text-weight-${provider.providerType}`}>
                      {provider.weight}
                    </span>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
          <CardTitle className="text-sm font-medium">Optimal Routing Weights</CardTitle>
          <TrendingUp className="w-4 h-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            {Object.entries(data.optimalWeights).map(([provider, weight]) => (
              <div key={provider} className="text-center space-y-1" data-testid={`text-optimal-weight-${provider}`}>
                <div className="flex items-center justify-center gap-1">
                  <div className={`w-2 h-2 rounded-full ${PROVIDER_COLORS[provider]}`} />
                  <span className="text-xs text-muted-foreground">{PROVIDER_LABELS[provider] || provider}</span>
                </div>
                <div className="text-2xl font-bold">{weight}</div>
                <div className="text-xs text-muted-foreground">
                  {Math.round((weight / Object.values(data.optimalWeights).reduce((a, b) => a + b, 0)) * 100)}% traffic
                </div>
              </div>
            ))}
          </div>

          <div className="mt-4 p-3 bg-muted rounded-md">
            <h4 className="text-sm font-medium mb-2">How it works</h4>
            <ul className="text-xs text-muted-foreground space-y-1">
              <li>Open Rate (40%): Providers with higher open rates get more traffic — this drives revenue</li>
              <li>Deliverability (25%): Providers that successfully deliver without bounces are prioritized</li>
              <li>Cost (20%): Cheaper providers get a boost, but won't override better performance</li>
              <li>Click Rate (15%): Providers whose emails get more clicks are favored</li>
              <li>Weights auto-adjust as more data comes in — the system learns which provider works best</li>
            </ul>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
          <CardTitle className="text-sm font-medium">Cost per 1,000 Emails</CardTitle>
          <DollarSign className="w-4 h-4 text-muted-foreground" />
        </CardHeader>
        <CardContent>
          <div className="space-y-2">
            {Object.entries(data.costs).map(([provider, cost]) => (
              <div key={provider} className="flex items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <div className={`w-2 h-2 rounded-full ${PROVIDER_COLORS[provider]}`} />
                  <span className="text-sm">{PROVIDER_LABELS[provider] || provider}</span>
                </div>
                <span className="text-sm font-mono font-medium" data-testid={`text-cost-${provider}`}>
                  ${cost.toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
