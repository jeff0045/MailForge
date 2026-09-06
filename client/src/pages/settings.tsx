import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { Progress } from "@/components/ui/progress";
import {
  Bell,
  Shield,
  Mail,
  Globe,
  Database,
  AlertTriangle,
  Save,
  Rocket,
  Server,
  CheckCircle2,
  XCircle,
  Loader2,
  ExternalLink,
  Package,
  Upload,
  RefreshCw,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useState, useEffect, useRef } from "react";

const DEPLOY_STEPS = [
  { label: "Packaging application...", icon: Package, duration: 5000 },
  { label: "Uploading to OVH server...", icon: Upload, duration: 15000 },
  { label: "Installing dependencies...", icon: Database, duration: 20000 },
  { label: "Restarting application...", icon: RefreshCw, duration: 5000 },
  { label: "Running health check...", icon: CheckCircle2, duration: 3000 },
];

export default function SettingsPage() {
  const { toast } = useToast();
  const [deployLogs, setDeployLogs] = useState<string[]>([]);
  const [deployProgress, setDeployProgress] = useState(0);
  const [deployStep, setDeployStep] = useState(0);
  const progressInterval = useRef<NodeJS.Timeout | null>(null);

  const { data: ovhStatus, refetch: refetchStatus } = useQuery({
    queryKey: ["/api/deploy/ovh/status"],
    refetchInterval: 30000,
  });

  const startProgressSimulation = () => {
    setDeployProgress(0);
    setDeployStep(0);
    
    let currentStep = 0;
    let stepProgress = 0;
    const totalSteps = DEPLOY_STEPS.length;
    const progressPerStep = 100 / totalSteps;
    
    progressInterval.current = setInterval(() => {
      if (currentStep >= totalSteps) {
        if (progressInterval.current) clearInterval(progressInterval.current);
        return;
      }
      
      const stepDuration = DEPLOY_STEPS[currentStep].duration;
      const incrementsPerStep = stepDuration / 200; // Update every 200ms
      const progressIncrement = progressPerStep / incrementsPerStep;
      
      stepProgress += progressIncrement;
      const totalProgress = (currentStep * progressPerStep) + Math.min(stepProgress, progressPerStep);
      
      setDeployProgress(Math.min(totalProgress, 95)); // Cap at 95% until complete
      
      if (stepProgress >= progressPerStep) {
        currentStep++;
        stepProgress = 0;
        setDeployStep(currentStep);
      }
    }, 200);
  };

  const stopProgressSimulation = (success: boolean) => {
    if (progressInterval.current) {
      clearInterval(progressInterval.current);
      progressInterval.current = null;
    }
    if (success) {
      setDeployProgress(100);
      setDeployStep(DEPLOY_STEPS.length);
    }
  };

  useEffect(() => {
    return () => {
      if (progressInterval.current) clearInterval(progressInterval.current);
    };
  }, []);

  const deployMutation = useMutation({
    mutationFn: async () => {
      startProgressSimulation();
      const response = await apiRequest("POST", "/api/deploy/ovh");
      return response;
    },
    onSuccess: (data: any) => {
      stopProgressSimulation(true);
      setDeployLogs(data.logs || []);
      toast({
        title: "Deployment Successful",
        description: data.message || "Deployed to OVH production server",
      });
      refetchStatus();
    },
    onError: (error: any) => {
      stopProgressSimulation(false);
      setDeployProgress(0);
      toast({
        title: "Deployment Failed",
        description: error.message || "Failed to deploy to OVH",
        variant: "destructive",
      });
    },
  });

  const handleSave = () => {
    toast({
      title: "Settings saved",
      description: "Your settings have been updated successfully.",
    });
  };

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Settings"
        description="Configure your email platform settings"
      />

      <div className="grid gap-6">
        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-primary/10 text-primary">
                <Mail className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Email Settings</CardTitle>
                <CardDescription>Configure default email sending behavior</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="default-from-name">Default From Name</Label>
                <Input
                  id="default-from-name"
                  placeholder="Your Company"
                  data-testid="input-default-from-name"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="default-from-email">Default From Email</Label>
                <Input
                  id="default-from-email"
                  placeholder="noreply@example.com"
                  data-testid="input-default-from-email"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="default-reply-to">Default Reply-To</Label>
              <Input
                id="default-reply-to"
                placeholder="support@example.com"
                data-testid="input-default-reply-to"
              />
            </div>
            <Separator />
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Track Opens</Label>
                <p className="text-xs text-muted-foreground">
                  Add tracking pixel to emails
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-track-opens" />
            </div>
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Track Clicks</Label>
                <p className="text-xs text-muted-foreground">
                  Rewrite links to track clicks
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-track-clicks" />
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10 text-amber-500">
                <Bell className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Notifications</CardTitle>
                <CardDescription>Configure alert notifications</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="alert-email">Alert Email</Label>
              <Input
                id="alert-email"
                placeholder="admin@example.com"
                data-testid="input-alert-email"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="slack-webhook">Slack Webhook URL</Label>
              <Input
                id="slack-webhook"
                placeholder="https://hooks.slack.com/services/..."
                data-testid="input-slack-webhook"
              />
            </div>
            <Separator />
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Bounce Rate Alerts</Label>
                <p className="text-xs text-muted-foreground">
                  Alert when bounce rate exceeds threshold
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-bounce-alerts" />
            </div>
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Complaint Alerts</Label>
                <p className="text-xs text-muted-foreground">
                  Alert when complaints are received
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-complaint-alerts" />
            </div>
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Node Offline Alerts</Label>
                <p className="text-xs text-muted-foreground">
                  Alert when a node goes offline
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-node-alerts" />
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-500">
                <Shield className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Compliance</CardTitle>
                <CardDescription>GDPR, CAN-SPAM, and other compliance settings</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Auto-add Unsubscribe Link</Label>
                <p className="text-xs text-muted-foreground">
                  Automatically add List-Unsubscribe header
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-unsubscribe-link" />
            </div>
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <Label>Physical Address Footer</Label>
                <p className="text-xs text-muted-foreground">
                  Include physical address in email footer
                </p>
              </div>
              <Switch defaultChecked data-testid="switch-address-footer" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="physical-address">Company Physical Address</Label>
              <Input
                id="physical-address"
                placeholder="123 Main St, City, State 12345"
                data-testid="input-physical-address"
              />
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-blue-500/10 text-blue-500">
                <Globe className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Rate Limiting</CardTitle>
                <CardDescription>Configure global sending limits</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="global-hourly-limit">Global Hourly Limit</Label>
                <Input
                  id="global-hourly-limit"
                  type="number"
                  placeholder="10000"
                  data-testid="input-hourly-limit"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="global-daily-limit">Global Daily Limit</Label>
                <Input
                  id="global-daily-limit"
                  type="number"
                  placeholder="100000"
                  data-testid="input-daily-limit"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="queue-batch-size">Queue Batch Size</Label>
              <Input
                id="queue-batch-size"
                type="number"
                placeholder="100"
                data-testid="input-batch-size"
              />
              <p className="text-xs text-muted-foreground">
                Number of emails to process per batch
              </p>
            </div>
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-purple-500/10 text-purple-500">
                <Rocket className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Deploy to Production</CardTitle>
                <CardDescription>Push changes to OVH production server</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-4 bg-purple-500/5 rounded-lg border border-purple-500/20">
              <div className="flex items-center gap-3">
                <Server className="h-5 w-5 text-purple-500" />
                <div>
                  <p className="font-medium text-sm">OVH Production Server</p>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {(ovhStatus as any)?.configured ? (
                      <>
                        {(ovhStatus as any)?.status === "online" ? (
                          <CheckCircle2 className="h-3 w-3 text-green-500" />
                        ) : (
                          <XCircle className="h-3 w-3 text-red-500" />
                        )}
                        <span>Status: {(ovhStatus as any)?.status || "unknown"}</span>
                        {(ovhStatus as any)?.url && (
                          <a
                            href={(ovhStatus as any).url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1 text-primary hover:underline"
                          >
                            <ExternalLink className="h-3 w-3" />
                            Open
                          </a>
                        )}
                      </>
                    ) : (
                      <span>Not configured - add OVH_SSH_* secrets</span>
                    )}
                  </div>
                </div>
              </div>
              <Button
                onClick={() => deployMutation.mutate()}
                disabled={deployMutation.isPending || !(ovhStatus as any)?.configured}
                data-testid="button-deploy-ovh"
              >
                {deployMutation.isPending ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                    Deploying...
                  </>
                ) : (
                  <>
                    <Rocket className="h-4 w-4 mr-2" />
                    Deploy to OVH
                  </>
                )}
              </Button>
            </div>
            {deployMutation.isPending && (
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  {deployStep < DEPLOY_STEPS.length ? (
                    <>
                      {(() => {
                        const StepIcon = DEPLOY_STEPS[deployStep].icon;
                        return <StepIcon className="h-4 w-4 text-primary animate-pulse" />;
                      })()}
                      <span className="text-sm font-medium">{DEPLOY_STEPS[deployStep].label}</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-4 w-4 text-green-500" />
                      <span className="text-sm font-medium">Completing...</span>
                    </>
                  )}
                </div>
                <Progress value={deployProgress} className="h-2" />
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>Step {Math.min(deployStep + 1, DEPLOY_STEPS.length)} of {DEPLOY_STEPS.length}</span>
                  <span>{Math.round(deployProgress)}%</span>
                </div>
              </div>
            )}
            {deployLogs.length > 0 && !deployMutation.isPending && (
              <div className="space-y-2">
                {deployProgress === 100 && (
                  <div className="flex items-center gap-2 text-green-500 text-sm font-medium">
                    <CheckCircle2 className="h-4 w-4" />
                    Deployment Complete
                  </div>
                )}
                <div className="p-3 bg-muted/50 rounded-lg font-mono text-xs max-h-40 overflow-auto">
                  {deployLogs.map((log, i) => (
                    <div key={i} className="text-muted-foreground">{log}</div>
                  ))}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader>
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-red-500/10 text-red-500">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <CardTitle className="text-base">Danger Zone</CardTitle>
                <CardDescription>Destructive actions</CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center justify-between p-4 bg-red-500/5 rounded-lg border border-red-500/20">
              <div>
                <p className="font-medium text-sm">Clear All Queued Emails</p>
                <p className="text-xs text-muted-foreground">
                  This will cancel all pending emails in the queue
                </p>
              </div>
              <Button variant="destructive" size="sm" data-testid="button-clear-queue">
                Clear Queue
              </Button>
            </div>
            <div className="flex items-center justify-between p-4 bg-red-500/5 rounded-lg border border-red-500/20">
              <div>
                <p className="font-medium text-sm">Reset Daily Counters</p>
                <p className="text-xs text-muted-foreground">
                  Reset all node and domain daily send counts
                </p>
              </div>
              <Button variant="destructive" size="sm" data-testid="button-reset-counters">
                Reset Counters
              </Button>
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-end">
          <Button onClick={handleSave} data-testid="button-save-settings">
            <Save className="h-4 w-4 mr-2" />
            Save Settings
          </Button>
        </div>
      </div>
    </div>
  );
}
