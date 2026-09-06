import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Loader2, RefreshCw, TrendingUp, TrendingDown, Mail, MousePointerClick, Eye, ShieldAlert, AlertTriangle, CheckCircle } from "lucide-react";
import { useToast } from "@/hooks/use-toast";

interface BrandMetrics {
  brandId: number;
  brandName: string;
  sent: number;
  delivered: number;
  bounced: number;
  opened: number;
  clicked: number;
  suppressed: number;
  openRate: number;
  clickRate: number;
  bounceRate: number;
}

interface IspMetrics {
  isp: string;
  sent: number;
  bounced: number;
  opened: number;
  clicked: number;
  openRate: number;
  bounceRate: number;
}

interface NodeMetrics {
  nodeId: number;
  nodeName: string;
  sent: number;
  bounced: number;
  opened: number;
  warmupDay: number;
  status: string;
}

interface DailyReport {
  id: number;
  reportDate: string;
  totalSent: number;
  totalDelivered: number;
  totalBounced: number;
  totalOpened: number;
  totalClicked: number;
  totalSuppressed: number;
  totalFailed: number;
  openRate: string;
  clickRate: string;
  bounceRate: string;
  suppressionRate: string;
  byBrand: string | BrandMetrics[];
  byIsp: string | IspMetrics[];
  byNode: string | NodeMetrics[];
  recommendations: string;
  healthScore: number;
  createdAt: string;
}

function getHealthColor(score: number): string {
  if (score >= 80) return "text-green-600 dark:text-green-400";
  if (score >= 60) return "text-yellow-600 dark:text-yellow-400";
  if (score >= 40) return "text-orange-600 dark:text-orange-400";
  return "text-red-600 dark:text-red-400";
}

function getHealthBadgeVariant(score: number): "default" | "secondary" | "destructive" | "outline" {
  if (score >= 80) return "default";
  if (score >= 60) return "secondary";
  return "destructive";
}

function parseJson<T>(data: string | T): T {
  if (typeof data === "string") {
    try { return JSON.parse(data); } catch { return [] as unknown as T; }
  }
  return data;
}

function MetricCard({ title, value, subtitle, icon: Icon }: { title: string; value: string | number; subtitle?: string; icon: any }) {
  return (
    <Card data-testid={`card-metric-${title.toLowerCase().replace(/\s/g, '-')}`}>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
        <Icon className="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value}</div>
        {subtitle && <p className="text-xs text-muted-foreground mt-1">{subtitle}</p>}
      </CardContent>
    </Card>
  );
}

function ReportDetail({ report }: { report: DailyReport }) {
  const brandData = parseJson<BrandMetrics[]>(report.byBrand);
  const ispData = parseJson<IspMetrics[]>(report.byIsp);
  const nodeData = parseJson<NodeMetrics[]>(report.byNode);
  const reportDate = new Date(report.reportDate).toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-xl font-semibold" data-testid="text-report-date">{reportDate}</h2>
          <p className="text-sm text-muted-foreground">Generated {new Date(report.createdAt).toLocaleTimeString()}</p>
        </div>
        <Badge variant={getHealthBadgeVariant(report.healthScore)} className="text-lg px-4 py-1" data-testid="badge-health-score">
          Health: {report.healthScore}/100
        </Badge>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <MetricCard title="Sent" value={report.totalSent.toLocaleString()} icon={Mail} />
        <MetricCard title="Opened" value={report.totalOpened.toLocaleString()} subtitle={`${report.openRate}% rate`} icon={Eye} />
        <MetricCard title="Clicked" value={report.totalClicked.toLocaleString()} subtitle={`${report.clickRate}% rate`} icon={MousePointerClick} />
        <MetricCard title="Bounced" value={report.totalBounced.toLocaleString()} subtitle={`${report.bounceRate}% rate`} icon={ShieldAlert} />
      </div>

      {report.recommendations && (
        <Card data-testid="card-recommendations">
          <CardHeader className="pb-3">
            <CardTitle className="text-base flex items-center gap-2">
              <AlertTriangle className="h-4 w-4" />
              AI Recommendations
            </CardTitle>
          </CardHeader>
          <CardContent>
            <pre className="text-sm whitespace-pre-wrap font-mono bg-muted/50 p-4 rounded-md">{report.recommendations}</pre>
          </CardContent>
        </Card>
      )}

      {brandData.length > 0 && (
        <Card data-testid="card-brand-breakdown">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Brand Performance</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-2 px-3 font-medium">Brand</th>
                    <th className="text-right py-2 px-3 font-medium">Sent</th>
                    <th className="text-right py-2 px-3 font-medium">Opened</th>
                    <th className="text-right py-2 px-3 font-medium">Clicked</th>
                    <th className="text-right py-2 px-3 font-medium">Bounced</th>
                    <th className="text-right py-2 px-3 font-medium">Suppressed</th>
                    <th className="text-right py-2 px-3 font-medium">Open %</th>
                    <th className="text-right py-2 px-3 font-medium">Bounce %</th>
                  </tr>
                </thead>
                <tbody>
                  {brandData.map((brand, idx) => (
                    <tr key={brand.brandId || idx} className="border-b last:border-0">
                      <td className="py-2 px-3 font-medium" data-testid={`text-brand-name-${brand.brandId}`}>{brand.brandName}</td>
                      <td className="text-right py-2 px-3">{brand.sent}</td>
                      <td className="text-right py-2 px-3">{brand.opened}</td>
                      <td className="text-right py-2 px-3">{brand.clicked}</td>
                      <td className="text-right py-2 px-3">{brand.bounced}</td>
                      <td className="text-right py-2 px-3">{brand.suppressed}</td>
                      <td className="text-right py-2 px-3">
                        <span className={brand.openRate > 20 ? "text-green-600 dark:text-green-400" : brand.openRate > 10 ? "text-yellow-600 dark:text-yellow-400" : "text-red-600 dark:text-red-400"}>
                          {brand.openRate.toFixed(1)}%
                        </span>
                      </td>
                      <td className="text-right py-2 px-3">
                        <span className={brand.bounceRate < 2 ? "text-green-600 dark:text-green-400" : brand.bounceRate < 5 ? "text-yellow-600 dark:text-yellow-400" : "text-red-600 dark:text-red-400"}>
                          {brand.bounceRate.toFixed(1)}%
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {ispData.length > 0 && (
        <Card data-testid="card-isp-breakdown">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">ISP Distribution</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-2 px-3 font-medium">ISP</th>
                    <th className="text-right py-2 px-3 font-medium">Sent</th>
                    <th className="text-right py-2 px-3 font-medium">Bounced</th>
                    <th className="text-right py-2 px-3 font-medium">Bounce %</th>
                  </tr>
                </thead>
                <tbody>
                  {ispData.map((isp, idx) => (
                    <tr key={isp.isp || idx} className="border-b last:border-0">
                      <td className="py-2 px-3 font-medium uppercase" data-testid={`text-isp-name-${isp.isp}`}>{isp.isp}</td>
                      <td className="text-right py-2 px-3">{isp.sent}</td>
                      <td className="text-right py-2 px-3">{isp.bounced}</td>
                      <td className="text-right py-2 px-3">
                        <span className={isp.bounceRate < 2 ? "text-green-600 dark:text-green-400" : isp.bounceRate < 5 ? "text-yellow-600 dark:text-yellow-400" : "text-red-600 dark:text-red-400"}>
                          {isp.bounceRate.toFixed(1)}%
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {nodeData.length > 0 && (
        <Card data-testid="card-node-breakdown">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Node Performance</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="text-left py-2 px-3 font-medium">Node</th>
                    <th className="text-right py-2 px-3 font-medium">Sent</th>
                    <th className="text-right py-2 px-3 font-medium">Bounced</th>
                    <th className="text-right py-2 px-3 font-medium">Warmup Day</th>
                    <th className="text-left py-2 px-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {nodeData.map((node, idx) => (
                    <tr key={node.nodeId || idx} className="border-b last:border-0">
                      <td className="py-2 px-3 font-medium" data-testid={`text-node-name-${node.nodeId}`}>{node.nodeName}</td>
                      <td className="text-right py-2 px-3">{node.sent}</td>
                      <td className="text-right py-2 px-3">{node.bounced}</td>
                      <td className="text-right py-2 px-3">{node.warmupDay > 0 ? `Day ${node.warmupDay}` : "Warmed"}</td>
                      <td className="py-2 px-3">
                        <Badge variant={node.status === "active" ? "default" : "secondary"} className="text-xs">
                          {node.status}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

export default function DailyReportsPage() {
  const { toast } = useToast();

  const { data: reports, isLoading } = useQuery<DailyReport[]>({
    queryKey: ["/api/reports/daily"],
  });

  const generateMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/reports/daily/generate");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/reports/daily"] });
      toast({ title: "Report generated", description: "Daily report has been generated successfully." });
    },
    onError: (error: Error) => {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    },
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const latestReport = reports?.[0];

  return (
    <div className="p-6 space-y-6 max-w-7xl mx-auto">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold" data-testid="text-page-title">Daily Delivery Reports</h1>
          <p className="text-muted-foreground text-sm">Automated delivery intelligence with AI recommendations</p>
        </div>
        <Button
          onClick={() => generateMutation.mutate()}
          disabled={generateMutation.isPending}
          data-testid="button-generate-report"
        >
          {generateMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <RefreshCw className="h-4 w-4 mr-2" />}
          Generate Report Now
        </Button>
      </div>

      {latestReport ? (
        <ReportDetail report={latestReport} />
      ) : (
        <Card>
          <CardContent className="flex flex-col items-center justify-center py-12">
            <CheckCircle className="h-12 w-12 text-muted-foreground mb-4" />
            <h3 className="text-lg font-medium mb-2">No Reports Yet</h3>
            <p className="text-muted-foreground text-sm mb-4">Reports are generated automatically at midnight UTC, or you can generate one now.</p>
            <Button onClick={() => generateMutation.mutate()} disabled={generateMutation.isPending} data-testid="button-generate-first-report">
              Generate First Report
            </Button>
          </CardContent>
        </Card>
      )}

      {reports && reports.length > 1 && (
        <Card data-testid="card-report-history">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Report History</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {reports.slice(1).map((report) => (
                <div key={report.id} className="flex items-center justify-between gap-4 flex-wrap p-3 rounded-md hover-elevate border">
                  <div>
                    <span className="font-medium">{new Date(report.reportDate).toLocaleDateString()}</span>
                    <span className="text-muted-foreground text-sm ml-3">
                      {report.totalSent} sent, {report.totalOpened} opens ({report.openRate}%)
                    </span>
                  </div>
                  <Badge variant={getHealthBadgeVariant(report.healthScore)}>
                    {report.healthScore}/100
                  </Badge>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
