import { useLocation, Link } from "wouter";
import {
  LayoutDashboard,
  Server,
  Globe,
  Mail,
  FileText,
  Users,
  Filter,
  ListX,
  Activity,
  Settings,
  Key,
  Send,
  Flame,
  Search,
  HeartPulse,
  Building2,
  BarChart3,
  Languages,
  TestTube,
  Brain,
  Shield,
  ClipboardList,
  ArrowRightLeft,
  TrendingUp,
} from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarHeader,
  SidebarFooter,
} from "@/components/ui/sidebar";

const navigationGroups = [
  {
    label: "Overview",
    items: [
      { title: "Dashboard", url: "/", icon: LayoutDashboard },
      { title: "Analytics", url: "/analytics", icon: BarChart3 },
      { title: "Brands", url: "/brands", icon: Building2 },
    ],
  },
  {
    label: "Sending",
    items: [
      { title: "Campaigns", url: "/campaigns", icon: Mail },
      { title: "Templates", url: "/templates", icon: FileText },
      { title: "Translations", url: "/translations", icon: Languages },
      { title: "Send Queue", url: "/queue", icon: Send },
    ],
  },
  {
    label: "Infrastructure",
    items: [
      { title: "Nodes", url: "/nodes", icon: Server },
      { title: "Domains", url: "/domains", icon: Globe },
      { title: "Domain Checker", url: "/domain-checker", icon: Search },
      { title: "Warmup", url: "/warmup", icon: Flame },
    ],
  },
  {
    label: "Contacts",
    items: [
      { title: "All Contacts", url: "/contacts", icon: Users },
      { title: "Lists", url: "/lists", icon: Users },
      { title: "Segments", url: "/segments", icon: Filter },
      { title: "Suppression", url: "/suppression", icon: ListX },
    ],
  },
  {
    label: "Monitoring",
    items: [
      { title: "Daily Reports", url: "/daily-reports", icon: ClipboardList },
      { title: "Brain Deliveries", url: "/brain-deliveries", icon: Brain },
      { title: "Cross-Verification", url: "/reconciliation", icon: ArrowRightLeft },
      { title: "Provider ROI", url: "/provider-roi", icon: TrendingUp },
      { title: "System Health", url: "/system-health", icon: HeartPulse },
      { title: "Infrastructure", url: "/infrastructure", icon: Shield },
      { title: "Delivery Test", url: "/delivery-test", icon: TestTube },
      { title: "Events", url: "/events", icon: Activity },
      { title: "Promotions Feed", url: "/promotions", icon: Send },
    ],
  },
  {
    label: "Settings",
    items: [
      { title: "API Keys", url: "/api-keys", icon: Key },
      { title: "Settings", url: "/settings", icon: Settings },
    ],
  },
];

export function AppSidebar() {
  const [location] = useLocation();

  return (
    <Sidebar>
      <SidebarHeader className="border-b border-sidebar-border px-4 py-4">
        <Link href="/" className="flex items-center gap-2" data-testid="link-home">
          <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Mail className="h-4 w-4" />
          </div>
          <div className="flex flex-col">
            <span className="text-sm font-semibold text-sidebar-foreground">MailForge</span>
            <span className="text-xs text-muted-foreground">Email Platform</span>
          </div>
        </Link>
      </SidebarHeader>
      <SidebarContent className="px-2 py-2">
        {navigationGroups.map((group) => (
          <SidebarGroup key={group.label}>
            <SidebarGroupLabel className="px-2 text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {group.label}
            </SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {group.items.map((item) => {
                  const isActive = location === item.url || 
                    (item.url !== "/" && location.startsWith(item.url));
                  return (
                    <SidebarMenuItem key={item.title}>
                      <SidebarMenuButton
                        asChild
                        isActive={isActive}
                        className="gap-3"
                      >
                        <Link
                          href={item.url}
                          data-testid={`link-nav-${item.title.toLowerCase().replace(/\s+/g, "-")}`}
                        >
                          <item.icon className="h-4 w-4" />
                          <span>{item.title}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter className="border-t border-sidebar-border px-4 py-3">
        <div className="text-xs text-muted-foreground">
          Version 1.0.0
        </div>
      </SidebarFooter>
    </Sidebar>
  );
}
