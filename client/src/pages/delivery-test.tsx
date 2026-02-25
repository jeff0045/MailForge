import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import {
  Mail,
  Play,
  RefreshCw,
  CheckCircle2,
  XCircle,
  AlertTriangle,
  Inbox,
  ShieldAlert,
  Clock,
  Server,
  Shield,
  Loader2,
} from "lucide-react";

interface DeliveryTestResult {
  nodeId: number;
  nodeName: string;
  nodeHost: string;
  smtpSendSuccess: boolean;
  smtpError?: string;
  deliveryStatus: "delivered_inbox" | "delivered_spam" | "not_found" | "check_failed" | "pending";
  deliveryFolder?: string;
  messageId?: string;
  dkimHeader?: boolean;
  duration?: number;
  checkedAt: string;
}

interface DeliveryTestResponse {
  status: string;
  testedAt?: string;
  results?: DeliveryTestResult[];
  message?: string;
}

function DeliveryStatusBadge({ status }: { status: string }) {
  switch (status) {
    case "delivered_inbox":
      return (
        <Badge variant="default" className="gap-1">
          <Inbox className="w-3 h-3" /> Inbox
        </Badge>
      );
    case "delivered_spam":
      return (
        <Badge variant="outline" className="gap-1">
          <ShieldAlert className="w-3 h-3" /> Spam
        </Badge>
      );
    case "not_found":
      return (
        <Badge variant="destructive" className="gap-1">
          <XCircle className="w-3 h-3" /> Not Found
        </Badge>
      );
    case "check_failed":
      return (
        <Badge variant="destructive" className="gap-1">
          <AlertTriangle className="w-3 h-3" /> Failed
        </Badge>
      );
    case "pending":
      return (
        <Badge variant="secondary" className="gap-1">
          <Clock className="w-3 h-3" /> Pending
        </Badge>
      );
    default:
      return <Badge variant="secondary">{status}</Badge>;
  }
}

export default function DeliveryTestPage() {
  const { toast } = useToast();
  const [gmailEmail, setGmailEmail] = useState("");
  const [gmailAppPassword, setGmailAppPassword] = useState("");
  const [fromEmail, setFromEmail] = useState("noreply@play-777-now.com");
  const [isRunning, setIsRunning] = useState(false);

  const savedConfigQuery = useQuery<{ configured: boolean }>({
    queryKey: ["/api/delivery-test/config"],
  });

  const resultsQuery = useQuery<DeliveryTestResponse>({
    queryKey: ["/api/delivery-test/results"],
    refetchInterval: isRunning ? 5000 : false,
  });

  useEffect(() => {
    if (resultsQuery.data?.status === "complete" && isRunning) {
      setIsRunning(false);
    }
  }, [resultsQuery.data?.status, isRunning]);

  const startTestMutation = useMutation({
    mutationFn: async () => {
      if (!gmailEmail && !savedConfigQuery.data?.configured) {
        throw new Error("Gmail email is required. Enter credentials or save config first.");
      }
      const res = await apiRequest("POST", "/api/delivery-test/gmail", {
        gmailEmail: gmailEmail || undefined,
        gmailAppPassword: gmailAppPassword || undefined,
        fromEmail,
      });
      return res.json();
    },
    onSuccess: () => {
      setIsRunning(true);
      toast({ title: "Delivery test started", description: "Sending test emails through each node. Results will appear in 1-2 minutes." });
      setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ["/api/delivery-test/results"] });
      }, 10000);
    },
    onError: (error: Error) => {
      toast({ title: "Failed to start test", description: error.message, variant: "destructive" });
    },
  });

  const saveConfigMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/delivery-test/config", {
        gmailEmail,
        gmailAppPassword,
      });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Configuration saved", description: "Gmail credentials stored securely." });
      queryClient.invalidateQueries({ queryKey: ["/api/delivery-test/config"] });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to save config", description: error.message, variant: "destructive" });
    },
  });

  const results = resultsQuery.data?.results;
  const testedAt = resultsQuery.data?.testedAt;

  const inboxCount = results?.filter(r => r.deliveryStatus === "delivered_inbox").length || 0;
  const spamCount = results?.filter(r => r.deliveryStatus === "delivered_spam").length || 0;
  const failedCount = results?.filter(r => r.deliveryStatus === "not_found" || r.deliveryStatus === "check_failed").length || 0;
  const pendingCount = results?.filter(r => r.deliveryStatus === "pending").length || 0;

  return (
    <div className="flex flex-col gap-6 p-6">
      <PageHeader
        title="Delivery Test"
        description="Send test emails through each node and verify inbox vs spam placement via Gmail IMAP"
        actions={
          <Button
            data-testid="button-refresh-results"
            variant="outline"
            size="sm"
            onClick={() => queryClient.invalidateQueries({ queryKey: ["/api/delivery-test/results"] })}
          >
            <RefreshCw className="w-4 h-4 mr-2" />
            Refresh
          </Button>
        }
      />

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Mail className="w-4 h-4" />
              Gmail Test Configuration
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="gmail-email">Gmail Address</Label>
              <Input
                id="gmail-email"
                data-testid="input-gmail-email"
                type="email"
                placeholder="your-test@gmail.com"
                value={gmailEmail}
                onChange={(e) => setGmailEmail(e.target.value)}
              />
              {savedConfigQuery.data?.configured && !gmailEmail && (
                <p className="text-xs text-muted-foreground">
                  Saved credentials configured
                </p>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="gmail-password">App Password</Label>
              <Input
                id="gmail-password"
                data-testid="input-gmail-password"
                type="password"
                placeholder={savedConfigQuery.data?.configured ? "Using saved password" : "xxxx xxxx xxxx xxxx"}
                value={gmailAppPassword}
                onChange={(e) => setGmailAppPassword(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                Generate at Google Account &gt; Security &gt; App Passwords
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="from-email">From Address</Label>
              <Input
                id="from-email"
                data-testid="input-from-email"
                type="email"
                value={fromEmail}
                onChange={(e) => setFromEmail(e.target.value)}
              />
            </div>
            <div className="flex gap-2">
              <Button
                data-testid="button-save-config"
                variant="outline"
                onClick={() => saveConfigMutation.mutate()}
                disabled={!gmailEmail || !gmailAppPassword || saveConfigMutation.isPending}
              >
                {saveConfigMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
                Save Config
              </Button>
              <Button
                data-testid="button-run-test"
                onClick={() => startTestMutation.mutate()}
                disabled={
                  startTestMutation.isPending ||
                  isRunning ||
                  (!gmailEmail && !savedConfigQuery.data?.configured)
                }
              >
                {startTestMutation.isPending || isRunning ? (
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                ) : (
                  <Play className="w-4 h-4 mr-2" />
                )}
                {isRunning ? "Testing..." : "Run Delivery Test"}
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Shield className="w-4 h-4" />
              Summary
            </CardTitle>
          </CardHeader>
          <CardContent>
            {!results || results.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-8 text-center text-muted-foreground">
                <Mail className="w-10 h-10 mb-3 opacity-40" />
                <p className="text-sm">No test results yet</p>
                <p className="text-xs mt-1">Run a delivery test to see results</p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col items-center p-3 rounded-md bg-green-50 dark:bg-green-950/30">
                    <span className="text-2xl font-bold text-green-600 dark:text-green-400" data-testid="text-inbox-count">{inboxCount}</span>
                    <span className="text-xs text-green-700 dark:text-green-400">Inbox</span>
                  </div>
                  <div className="flex flex-col items-center p-3 rounded-md bg-amber-50 dark:bg-amber-950/30">
                    <span className="text-2xl font-bold text-amber-600 dark:text-amber-400" data-testid="text-spam-count">{spamCount}</span>
                    <span className="text-xs text-amber-700 dark:text-amber-400">Spam</span>
                  </div>
                  <div className="flex flex-col items-center p-3 rounded-md bg-red-50 dark:bg-red-950/30">
                    <span className="text-2xl font-bold text-red-600 dark:text-red-400" data-testid="text-failed-count">{failedCount}</span>
                    <span className="text-xs text-red-700 dark:text-red-400">Not Delivered</span>
                  </div>
                  <div className="flex flex-col items-center p-3 rounded-md bg-muted/50">
                    <span className="text-2xl font-bold text-muted-foreground" data-testid="text-pending-count">{pendingCount}</span>
                    <span className="text-xs text-muted-foreground">Pending</span>
                  </div>
                </div>
                {testedAt && (
                  <p className="text-xs text-muted-foreground text-center" data-testid="text-tested-at">
                    Last tested: {new Date(testedAt).toLocaleString()}
                  </p>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {results && results.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Server className="w-4 h-4" />
              Node Results
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {results.map((result) => (
                <div
                  key={result.nodeId}
                  data-testid={`card-result-${result.nodeId}`}
                  className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-md border"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <Server className="w-4 h-4 text-muted-foreground shrink-0" />
                    <div className="min-w-0">
                      <p className="font-medium text-sm truncate" data-testid={`text-node-name-${result.nodeId}`}>
                        {result.nodeName}
                      </p>
                      <p className="text-xs text-muted-foreground">{result.nodeHost}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 flex-wrap">
                    {result.smtpSendSuccess ? (
                      <Badge variant="secondary" className="gap-1">
                        <CheckCircle2 className="w-3 h-3 text-green-500" /> SMTP OK
                      </Badge>
                    ) : (
                      <Badge variant="destructive" className="gap-1">
                        <XCircle className="w-3 h-3" /> SMTP Failed
                      </Badge>
                    )}

                    <DeliveryStatusBadge status={result.deliveryStatus} />

                    {result.dkimHeader !== undefined && (
                      <Badge variant="secondary" className="gap-1">
                        <Shield className="w-3 h-3" />
                        DKIM {result.dkimHeader ? "Pass" : "Missing"}
                      </Badge>
                    )}

                    {result.duration && (
                      <span className="text-xs text-muted-foreground">
                        {(result.duration / 1000).toFixed(1)}s
                      </span>
                    )}
                  </div>

                  {result.smtpError && (
                    <p className="text-xs text-destructive mt-1 sm:mt-0 w-full">
                      {result.smtpError}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
