import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Flame, Pause, Play, RotateCcw, TrendingUp } from "lucide-react";
import type { SendingDomain } from "@shared/schema";
import { getWarmupDailyLimit } from "@shared/schema";

export default function WarmupPage() {
  const { toast } = useToast();

  const { data: domains, isLoading } = useQuery<SendingDomain[]>({
    queryKey: ["/api/warmup/domains"],
  });

  const updateWarmupMutation = useMutation({
    mutationFn: ({ id, warmupStatus }: { id: number; warmupStatus: string }) =>
      apiRequest("PATCH", `/api/warmup/domains/${id}`, { warmupStatus }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/warmup/domains"] });
      toast({
        title: "Warmup status updated",
        description: "The domain warmup status has been updated.",
      });
    },
  });

  const warmingDomains = domains?.filter((d) => d.warmupStatus === "warming") || [];
  const readyDomains = domains?.filter((d) => d.warmupStatus === "ready") || [];
  const pausedDomains = domains?.filter((d) => d.warmupStatus === "paused") || [];
  const notStartedDomains = domains?.filter((d) => d.warmupStatus === "not_started") || [];

  const warmupPlan = [
    { day: 1, limit: 20 },
    { day: 2, limit: 40 },
    { day: 3, limit: 80 },
    { day: 4, limit: 120 },
    { day: 5, limit: 200 },
    { day: 6, limit: 300 },
    { day: 7, limit: 500 },
    { day: 8, limit: 700 },
    { day: 9, limit: 1000 },
    { day: 10, limit: 1200 },
    { day: 15, limit: 2000 },
    { day: 20, limit: 5000 },
    { day: 25, limit: 10000 },
    { day: 30, limit: 25000 },
  ];

  if (isLoading) {
    return (
      <div className="space-y-6 p-6">
        <PageHeader title="Domain Warmup" description="Monitor and manage domain warming progress" />
        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Card key={i} className="animate-pulse">
              <CardContent className="p-6">
                <div className="h-20 bg-muted rounded" />
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      <PageHeader
        title="Domain Warmup"
        description="Monitor and manage domain warming progress to build sender reputation"
      />

      <div className="grid gap-4 sm:grid-cols-4">
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-amber-500/10">
                <Flame className="h-5 w-5 text-amber-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-warming-count">{warmingDomains.length}</div>
                <p className="text-xs text-muted-foreground">Warming</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-emerald-500/10">
                <TrendingUp className="h-5 w-5 text-emerald-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-ready-count">{readyDomains.length}</div>
                <p className="text-xs text-muted-foreground">Ready</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-muted">
                <Pause className="h-5 w-5 text-muted-foreground" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-paused-count">{pausedDomains.length}</div>
                <p className="text-xs text-muted-foreground">Paused</p>
              </div>
            </div>
          </CardContent>
        </Card>
        <Card className="overflow-visible">
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-md bg-blue-500/10">
                <RotateCcw className="h-5 w-5 text-blue-500" />
              </div>
              <div>
                <div className="text-2xl font-bold" data-testid="text-not-started-count">{notStartedDomains.length}</div>
                <p className="text-xs text-muted-foreground">Not Started</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium">Active Warmup Progress</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {warmingDomains.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">
                <Flame className="h-8 w-8 mx-auto mb-2 opacity-50" />
                <p className="text-sm">No domains currently warming</p>
              </div>
            ) : (
              warmingDomains.map((domain) => {
                const currentDay = domain.warmupDay || 1;
                const progress = Math.min((currentDay / 30) * 100, 100);
                const dailyLimit = getWarmupDailyLimit(currentDay);
                const usagePercent = domain.hardDailyLimit
                  ? Math.round(((domain.sentToday || 0) / dailyLimit) * 100)
                  : 0;

                return (
                  <div
                    key={domain.id}
                    className="p-4 rounded-lg bg-muted/50 space-y-3"
                    data-testid={`card-warmup-${domain.id}`}
                  >
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="font-medium font-mono text-sm">{domain.domain}</p>
                        <p className="text-xs text-muted-foreground">
                          Day {currentDay} of 30 • Limit: {dailyLimit.toLocaleString()}/day
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <StatusBadge status="warming" />
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() =>
                            updateWarmupMutation.mutate({ id: domain.id, warmupStatus: "paused" })
                          }
                          data-testid={`button-pause-warmup-${domain.id}`}
                        >
                          <Pause className="h-4 w-4" />
                        </Button>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>Overall Progress</span>
                        <span>{Math.round(progress)}%</span>
                      </div>
                      <Progress value={progress} className="h-2" />
                    </div>
                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>Today's Usage</span>
                        <span>
                          {(domain.sentToday || 0).toLocaleString()} / {dailyLimit.toLocaleString()}
                        </span>
                      </div>
                      <Progress value={usagePercent} className="h-1.5" />
                    </div>
                  </div>
                );
              })
            )}
          </CardContent>
        </Card>

        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium">Warmup Schedule</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {warmupPlan.map((item, index) => (
                <div
                  key={item.day}
                  className="flex items-center justify-between py-2 border-b border-border last:border-0"
                >
                  <div className="flex items-center gap-3">
                    <span className="w-8 h-8 flex items-center justify-center rounded-full bg-primary/10 text-primary text-xs font-medium">
                      {item.day}
                    </span>
                    <span className="text-sm">Day {item.day}</span>
                  </div>
                  <span className="text-sm font-medium">{item.limit.toLocaleString()} emails</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>

      {(pausedDomains.length > 0 || notStartedDomains.length > 0) && (
        <Card className="overflow-visible">
          <CardHeader className="pb-2">
            <CardTitle className="text-base font-medium">Other Domains</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {[...pausedDomains, ...notStartedDomains].map((domain) => (
                <div
                  key={domain.id}
                  className="flex items-center justify-between p-3 rounded-lg bg-muted/30"
                  data-testid={`card-domain-${domain.id}`}
                >
                  <div className="flex items-center gap-3">
                    <span className="font-medium font-mono text-sm">{domain.domain}</span>
                    <StatusBadge status={domain.warmupStatus} />
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      updateWarmupMutation.mutate({ id: domain.id, warmupStatus: "warming" })
                    }
                    data-testid={`button-start-warmup-${domain.id}`}
                  >
                    <Play className="h-4 w-4 mr-2" />
                    {domain.warmupStatus === "paused" ? "Resume" : "Start"} Warmup
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
