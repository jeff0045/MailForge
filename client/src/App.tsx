import { useState } from "react";
import { Switch, Route } from "wouter";
import { queryClient } from "./lib/queryClient";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider, SidebarTrigger, SidebarInset } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { ThemeProvider } from "@/components/theme-provider";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { LogOut } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import NotFound from "@/pages/not-found";
import Dashboard from "@/pages/dashboard";
import NodesPage from "@/pages/nodes";
import DomainsPage from "@/pages/domains";
import CampaignsPage from "@/pages/campaigns";
import TemplatesPage from "@/pages/templates";
import QueuePage from "@/pages/queue";
import ListsPage from "@/pages/lists";
import SegmentsPage from "@/pages/segments";
import SuppressionPage from "@/pages/suppression";
import EventsPage from "@/pages/events";
import WarmupPage from "@/pages/warmup";
import ApiKeysPage from "@/pages/api-keys";
import SettingsPage from "@/pages/settings";
import DomainCheckerPage from "@/pages/domain-checker";
import ContactsPage from "@/pages/contacts";
import SystemHealthPage from "@/pages/system-health";
import BrandsPage from "@/pages/brands";
import AnalyticsPage from "@/pages/analytics";
import ListDetailPage from "@/pages/list-detail";
import TranslationsPage from "@/pages/translations";
import DeliveryTestPage from "@/pages/delivery-test";
import BrainDeliveriesPage from "@/pages/brain-deliveries";
import DailyReportsPage from "@/pages/daily-reports";
import InfrastructurePage from "@/pages/infrastructure";
import ReconciliationPage from "@/pages/reconciliation";
import ProviderROIPage from "@/pages/provider-roi";
import PromotionsPage from "@/pages/promotions";
import LoginPage from "@/pages/login";

function Router() {
  return (
    <Switch>
      <Route path="/" component={Dashboard} />
      <Route path="/nodes" component={NodesPage} />
      <Route path="/domains" component={DomainsPage} />
      <Route path="/campaigns" component={CampaignsPage} />
      <Route path="/templates" component={TemplatesPage} />
      <Route path="/queue" component={QueuePage} />
      <Route path="/contacts" component={ContactsPage} />
      <Route path="/lists/:id">{(params) => <ListDetailPage id={params.id} />}</Route>
      <Route path="/lists" component={ListsPage} />
      <Route path="/segments" component={SegmentsPage} />
      <Route path="/suppression" component={SuppressionPage} />
      <Route path="/events" component={EventsPage} />
      <Route path="/warmup" component={WarmupPage} />
      <Route path="/api-keys" component={ApiKeysPage} />
      <Route path="/settings" component={SettingsPage} />
      <Route path="/domain-checker" component={DomainCheckerPage} />
      <Route path="/system-health" component={SystemHealthPage} />
      <Route path="/brands" component={BrandsPage} />
      <Route path="/analytics" component={AnalyticsPage} />
      <Route path="/translations" component={TranslationsPage} />
      <Route path="/delivery-test" component={DeliveryTestPage} />
      <Route path="/daily-reports" component={DailyReportsPage} />
      <Route path="/brain-deliveries" component={BrainDeliveriesPage} />
      <Route path="/infrastructure" component={InfrastructurePage} />
      <Route path="/reconciliation" component={ReconciliationPage} />
      <Route path="/provider-roi" component={ProviderROIPage} />
      <Route path="/promotions" component={PromotionsPage} />
      <Route component={NotFound} />
    </Switch>
  );
}

function AuthenticatedApp() {
  const style = {
    "--sidebar-width": "16rem",
    "--sidebar-width-icon": "3rem",
  };

  const { data: authStatus, isLoading } = useQuery<{
    authenticated: boolean;
    authRequired: boolean;
  }>({
    queryKey: ["/api/auth/status"],
    refetchOnWindowFocus: false,
    retry: false,
  });

  const [logoutPending, setLogoutPending] = useState(false);

  const handleLogout = async () => {
    setLogoutPending(true);
    try {
      await apiRequest("POST", "/api/auth/logout");
      queryClient.invalidateQueries({ queryKey: ["/api/auth/status"] });
    } catch {
      setLogoutPending(false);
    }
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="animate-pulse text-muted-foreground">Loading...</div>
      </div>
    );
  }

  if (authStatus?.authRequired && !authStatus?.authenticated) {
    return (
      <LoginPage
        onLogin={() =>
          queryClient.invalidateQueries({ queryKey: ["/api/auth/status"] })
        }
      />
    );
  }

  return (
    <SidebarProvider style={style as React.CSSProperties}>
      <div className="flex h-screen w-full">
        <AppSidebar />
        <SidebarInset className="flex flex-col flex-1 overflow-hidden">
          <header className="flex h-12 items-center justify-between gap-4 border-b px-4">
            <SidebarTrigger data-testid="button-sidebar-toggle" />
            <div className="flex items-center gap-2">
              <ThemeToggle />
              {authStatus?.authRequired && (
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={handleLogout}
                  disabled={logoutPending}
                  title="Sign out"
                  data-testid="button-logout"
                >
                  <LogOut className="h-4 w-4" />
                </Button>
              )}
            </div>
          </header>
          <main className="flex-1 overflow-auto">
            <Router />
          </main>
        </SidebarInset>
      </div>
    </SidebarProvider>
  );
}

function App() {
  return (
    <ThemeProvider defaultTheme="dark" storageKey="mailstream-theme">
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <AuthenticatedApp />
          <Toaster />
        </TooltipProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

export default App;
