import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { 
  Search, 
  Shield, 
  ShieldCheck, 
  ShieldAlert, 
  ShieldX,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Globe,
  History,
  Loader2,
  ArrowRight
} from "lucide-react";
import { apiRequest } from "@/lib/queryClient";

const formSchema = z.object({
  domain: z.string().min(1, "Domain is required").regex(
    /^[a-zA-Z0-9][a-zA-Z0-9-]{0,61}[a-zA-Z0-9]?\.([a-zA-Z]{2,}\.?)+$/,
    "Please enter a valid domain (e.g., example.com)"
  ),
});

type FormValues = z.infer<typeof formSchema>;

type CheckStatus = "pass" | "warning" | "fail" | "unknown";
type RiskLevel = "low" | "medium" | "high" | "critical";

interface DomainCheckResult {
  domain: string;
  timestamp: string;
  blacklistCheck: {
    status: CheckStatus;
    listedOn: { name: string; listed: boolean; detail?: string }[];
    cleanOn: { name: string; listed: boolean }[];
    totalChecked: number;
  };
  dnsCheck: {
    status: CheckStatus;
    records: {
      hasMx: boolean;
      hasSpf: boolean;
      hasDkim: boolean;
      hasDmarc: boolean;
      mxRecords: string[];
      spfRecord: string | null;
      dmarcPolicy: string | null;
      nameservers: string[];
    };
    issues: string[];
  };
  historyCheck: {
    status: CheckStatus;
    result: {
      isNewDomain: boolean;
      hasMailHistory: boolean;
      potentiallyBurned: boolean;
      indicators: string[];
    };
  };
  readiness: {
    overall: number;
    riskLevel: RiskLevel;
    recommendation: "safe_to_buy" | "proceed_with_caution" | "high_risk" | "do_not_buy";
    factors: { name: string; score: number; weight: number; status: CheckStatus }[];
  };
  recommendations: string[];
}

function getStatusIcon(status: CheckStatus) {
  switch (status) {
    case "pass":
      return <CheckCircle2 className="h-5 w-5 text-green-500" />;
    case "warning":
      return <AlertTriangle className="h-5 w-5 text-yellow-500" />;
    case "fail":
      return <XCircle className="h-5 w-5 text-red-500" />;
    default:
      return <AlertTriangle className="h-5 w-5 text-muted-foreground" />;
  }
}

function getRiskBadge(level: RiskLevel) {
  const variants: Record<RiskLevel, { variant: "default" | "secondary" | "destructive" | "outline"; label: string }> = {
    low: { variant: "default", label: "Low Risk" },
    medium: { variant: "secondary", label: "Medium Risk" },
    high: { variant: "destructive", label: "High Risk" },
    critical: { variant: "destructive", label: "Critical" },
  };
  const config = variants[level];
  return <Badge variant={config.variant} data-testid="badge-risk-level">{config.label}</Badge>;
}

function getRecommendationBadge(rec: DomainCheckResult["readiness"]["recommendation"]) {
  const configs: Record<string, { icon: typeof ShieldCheck; label: string; className: string }> = {
    safe_to_buy: { icon: ShieldCheck, label: "Safe to Buy", className: "text-green-600 bg-green-50 dark:bg-green-950" },
    proceed_with_caution: { icon: Shield, label: "Proceed with Caution", className: "text-yellow-600 bg-yellow-50 dark:bg-yellow-950" },
    high_risk: { icon: ShieldAlert, label: "High Risk", className: "text-orange-600 bg-orange-50 dark:bg-orange-950" },
    do_not_buy: { icon: ShieldX, label: "Do Not Buy", className: "text-red-600 bg-red-50 dark:bg-red-950" },
  };
  const config = configs[rec];
  const Icon = config.icon;
  return (
    <div className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-md font-medium ${config.className}`} data-testid="badge-recommendation">
      <Icon className="h-4 w-4" />
      {config.label}
    </div>
  );
}

export default function DomainChecker() {
  const [result, setResult] = useState<DomainCheckResult | null>(null);

  const form = useForm<FormValues>({
    resolver: zodResolver(formSchema),
    defaultValues: { domain: "" },
  });

  const checkMutation = useMutation({
    mutationFn: async (values: FormValues) => {
      const response = await apiRequest("POST", "/api/domain-check", { domain: values.domain });
      return response.json();
    },
    onSuccess: (data: DomainCheckResult) => {
      setResult(data);
    },
    onError: (error: Error) => {
      console.error("Domain check failed:", error);
    },
  });

  const onSubmit = (values: FormValues) => {
    checkMutation.mutate(values);
  };

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        title="Domain Checker"
        description="Check if a domain is safe to purchase for email sending"
      />
      
      <div className="flex-1 overflow-auto p-6 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Search className="h-5 w-5" />
              Pre-Purchase Domain Analysis
            </CardTitle>
            <CardDescription>
              Enter a domain to check blacklist status, DNS history, and email readiness before buying
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Form {...form}>
              <form onSubmit={form.handleSubmit(onSubmit)} className="flex gap-3">
                <FormField
                  control={form.control}
                  name="domain"
                  render={({ field }) => (
                    <FormItem className="flex-1">
                      <FormLabel className="sr-only">Domain</FormLabel>
                      <FormControl>
                        <Input 
                          placeholder="example.com" 
                          {...field} 
                          data-testid="input-domain"
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <Button type="submit" disabled={checkMutation.isPending} data-testid="button-check-domain">
                  {checkMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      Check Domain
                      <ArrowRight className="h-4 w-4 ml-2" />
                    </>
                  )}
                </Button>
              </form>
            </Form>
          </CardContent>
        </Card>

        {checkMutation.isError && (
          <Card className="border-destructive">
            <CardContent className="pt-6">
              <div className="flex items-center gap-3 text-destructive">
                <XCircle className="h-5 w-5" />
                <div>
                  <p className="font-medium">Failed to check domain</p>
                  <p className="text-sm text-muted-foreground">Please try again or check if the domain is valid.</p>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {result && (
          <div className="space-y-6">
            <Card>
              <CardHeader>
                <div className="flex items-center justify-between flex-wrap gap-4">
                  <div>
                    <CardTitle className="text-2xl" data-testid="text-domain-result">{result.domain}</CardTitle>
                    <CardDescription>
                      Checked {new Date(result.timestamp).toLocaleString()}
                    </CardDescription>
                  </div>
                  <div className="flex items-center gap-3">
                    {getRiskBadge(result.readiness.riskLevel)}
                    {getRecommendationBadge(result.readiness.recommendation)}
                  </div>
                </div>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-sm font-medium">Overall Readiness Score</span>
                      <span className="text-2xl font-bold" data-testid="text-readiness-score">{result.readiness.overall}/100</span>
                    </div>
                    <Progress value={result.readiness.overall} className="h-3" />
                  </div>
                  
                  <Separator />
                  
                  <div className="grid gap-3">
                    {result.readiness.factors.map((factor) => (
                      <div key={factor.name} className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          {getStatusIcon(factor.status)}
                          <span className="text-sm">{factor.name}</span>
                          <Badge variant="outline" className="text-xs">
                            {factor.weight}% weight
                          </Badge>
                        </div>
                        <span className="font-medium">{factor.score}/100</span>
                      </div>
                    ))}
                  </div>
                </div>
              </CardContent>
            </Card>

            <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Shield className="h-4 w-4" />
                    Blacklist Status
                    {getStatusIcon(result.blacklistCheck.status)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <p className="text-sm text-muted-foreground">
                    Checked {result.blacklistCheck.totalChecked} major blacklists
                  </p>
                  
                  {result.blacklistCheck.listedOn.length > 0 ? (
                    <div className="space-y-2">
                      <p className="text-sm font-medium text-destructive">Listed on:</p>
                      {result.blacklistCheck.listedOn.map((bl) => (
                        <div key={bl.name} className="flex items-center gap-2 text-sm">
                          <XCircle className="h-3 w-3 text-destructive" />
                          {bl.name}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 text-sm text-green-600">
                      <CheckCircle2 className="h-4 w-4" />
                      Not listed on any checked blacklists
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Globe className="h-4 w-4" />
                    DNS Configuration
                    {getStatusIcon(result.dnsCheck.status)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div className="flex items-center gap-2">
                      {result.dnsCheck.records.hasMx ? (
                        <CheckCircle2 className="h-3 w-3 text-green-500" />
                      ) : (
                        <XCircle className="h-3 w-3 text-muted-foreground" />
                      )}
                      MX Records
                    </div>
                    <div className="flex items-center gap-2">
                      {result.dnsCheck.records.hasSpf ? (
                        <CheckCircle2 className="h-3 w-3 text-green-500" />
                      ) : (
                        <XCircle className="h-3 w-3 text-muted-foreground" />
                      )}
                      SPF
                    </div>
                    <div className="flex items-center gap-2">
                      {result.dnsCheck.records.hasDkim ? (
                        <CheckCircle2 className="h-3 w-3 text-green-500" />
                      ) : (
                        <XCircle className="h-3 w-3 text-muted-foreground" />
                      )}
                      DKIM
                    </div>
                    <div className="flex items-center gap-2">
                      {result.dnsCheck.records.hasDmarc ? (
                        <CheckCircle2 className="h-3 w-3 text-green-500" />
                      ) : (
                        <XCircle className="h-3 w-3 text-muted-foreground" />
                      )}
                      DMARC
                    </div>
                  </div>
                  
                  {result.dnsCheck.issues.length > 0 && (
                    <div className="space-y-1 pt-2 border-t">
                      {result.dnsCheck.issues.map((issue, i) => (
                        <p key={i} className="text-xs text-destructive">{issue}</p>
                      ))}
                    </div>
                  )}
                  
                  {!result.dnsCheck.records.hasMx && !result.dnsCheck.records.hasSpf && (
                    <p className="text-xs text-muted-foreground">
                      Clean slate - no existing mail configuration
                    </p>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="pb-3">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <History className="h-4 w-4" />
                    Domain History
                    {getStatusIcon(result.historyCheck.status)}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <div className="space-y-2 text-sm">
                    <div className="flex items-center gap-2">
                      {result.historyCheck.result.isNewDomain ? (
                        <>
                          <CheckCircle2 className="h-3 w-3 text-green-500" />
                          No previous mail history
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="h-3 w-3 text-yellow-500" />
                          Has existing mail infrastructure
                        </>
                      )}
                    </div>
                    
                    {result.historyCheck.result.potentiallyBurned && (
                      <Badge variant="destructive">Potentially Burned</Badge>
                    )}
                  </div>
                  
                  {result.historyCheck.result.indicators.length > 0 && (
                    <div className="space-y-1 pt-2 border-t">
                      {result.historyCheck.result.indicators.map((ind, i) => (
                        <p key={i} className="text-xs text-muted-foreground">{ind}</p>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            {result.recommendations.length > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Recommendations</CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="space-y-2">
                    {result.recommendations.map((rec, i) => (
                      <li key={i} className="flex items-start gap-2 text-sm">
                        <ArrowRight className="h-4 w-4 mt-0.5 text-primary shrink-0" />
                        {rec}
                      </li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
