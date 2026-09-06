import { useQuery } from "@tanstack/react-query";
import { useLocation, Link } from "wouter";
import { PageHeader } from "@/components/page-header";
import { DataTable } from "@/components/data-table";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ArrowLeft, Users, Mail, DollarSign } from "lucide-react";
import type { List, Contact } from "@shared/schema";

interface ListDetailProps {
  id: string;
}

function getSegmentBadge(segment: string | null) {
  switch (segment) {
    case "VIP":
      return <Badge variant="default" className="bg-amber-500 text-white">VIP</Badge>;
    case "Depositor":
      return <Badge variant="default" className="bg-green-600 text-white">Depositor</Badge>;
    case "BonusHunter":
      return <Badge variant="default" className="bg-red-600 text-white">BonusHunter</Badge>;
    case "Lead":
      return <Badge variant="secondary">Lead</Badge>;
    default:
      return <Badge variant="outline">Unknown</Badge>;
  }
}

export default function ListDetailPage({ id }: ListDetailProps) {
  const [, navigate] = useLocation();
  const listId = parseInt(id);

  const { data: list, isLoading: listLoading } = useQuery<List>({
    queryKey: ["/api/lists", listId],
    enabled: !isNaN(listId),
  });

  const { data: contacts, isLoading: contactsLoading } = useQuery<Contact[]>({
    queryKey: ["/api/lists", listId, "contacts"],
    enabled: !isNaN(listId),
  });

  const columns = [
    {
      key: "email" as const,
      header: "Email",
      render: (contact: Contact) => (
        <div className="flex items-center gap-2">
          <Mail className="h-4 w-4 text-muted-foreground" />
          <span className="font-medium">{contact.email}</span>
        </div>
      ),
    },
    {
      key: "firstName" as const,
      header: "Name",
      render: (contact: Contact) => (
        <span>{contact.firstName} {contact.lastName}</span>
      ),
    },
    {
      key: "financialSegment" as const,
      header: "Segment",
      render: (contact: Contact) => getSegmentBadge(contact.financialSegment),
    },
    {
      key: "totalDeposited" as const,
      header: "Deposits",
      render: (contact: Contact) => (
        <div className="flex items-center gap-1">
          <DollarSign className="h-4 w-4 text-muted-foreground" />
          <span>{contact.totalDeposited ? `$${Number(contact.totalDeposited).toLocaleString()}` : "$0"}</span>
        </div>
      ),
    },
    {
      key: "status" as const,
      header: "Status",
      render: (contact: Contact) => (
        <Badge variant={contact.status === "active" ? "default" : "secondary"}>
          {contact.status}
        </Badge>
      ),
    },
    {
      key: "createdAt" as const,
      header: "Added",
      render: (contact: Contact) => (
        <span className="text-muted-foreground">
          {contact.createdAt ? new Date(contact.createdAt).toLocaleDateString() : "-"}
        </span>
      ),
    },
  ];

  if (isNaN(listId)) {
    return (
      <div className="p-6">
        <p className="text-muted-foreground">Invalid list ID</p>
        <Button variant="outline" onClick={() => navigate("/lists")} className="mt-4">
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back to Lists
        </Button>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="icon" onClick={() => navigate("/lists")} data-testid="button-back-lists">
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <PageHeader
          title={listLoading ? "Loading..." : list?.name || "List"}
          description={list?.description || `View and manage contacts in this list`}
        />
      </div>

      <div className="flex items-center gap-4 text-sm text-muted-foreground">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4" />
          <span>{contacts?.length || 0} contacts</span>
        </div>
        {list?.createdAt && (
          <span>Created {new Date(list.createdAt).toLocaleDateString()}</span>
        )}
      </div>

      <DataTable
        columns={columns}
        data={contacts || []}
        isLoading={contactsLoading}
        getRowKey={(contact) => contact.id}
        emptyMessage="No contacts in this list yet."
        emptyIcon={<Users className="h-6 w-6 text-muted-foreground" />}
      />
    </div>
  );
}
