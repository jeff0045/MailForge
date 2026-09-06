import { useState, useEffect } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Plus, FileText, MoreHorizontal, Trash2, Copy, Edit, Wand2, Send, Search, Code, Eye, Users, Download, Upload, CheckCircle, AlertCircle } from "lucide-react";
import { Label } from "@/components/ui/label";
import JSZip from "jszip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/empty-state";
import type { Template, InsertTemplate, Node, SendingDomain } from "@shared/schema";

const templateFormSchema = z.object({
  name: z.string().min(1, "Template name is required"),
  brand: z.string().optional(),
  language: z.string().default("en"),
  subject: z.string().min(1, "Subject is required"),
  html: z.string().min(1, "HTML content is required"),
  plainText: z.string().optional(),
});

type TemplateFormValues = z.infer<typeof templateFormSchema>;

function htmlToPlainText(html: string): string {
  const div = document.createElement("div");
  div.innerHTML = html;
  
  div.querySelectorAll("br").forEach(br => br.replaceWith("\n"));
  div.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, li, tr").forEach(el => {
    el.prepend(document.createTextNode("\n"));
    el.append(document.createTextNode("\n"));
  });
  
  div.querySelectorAll("a").forEach(a => {
    const href = a.getAttribute("href");
    const text = a.textContent;
    if (href && text && !href.startsWith("{") && href !== text) {
      a.textContent = `${text} (${href})`;
    }
  });
  
  let text = div.textContent || div.innerText || "";
  text = text.replace(/\n{3,}/g, "\n\n");
  text = text.replace(/[ \t]+/g, " ");
  text = text.split("\n").map(line => line.trim()).join("\n");
  text = text.trim();
  
  return text;
}

export default function TemplatesPage() {
  const [isOpen, setIsOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<Template | null>(null);
  const [sendTestOpen, setSendTestOpen] = useState(false);
  const [sendTestTemplate, setSendTestTemplate] = useState<Template | null>(null);
  const [sendTestNodeId, setSendTestNodeId] = useState<string>("");
  const [sendTestDomainId, setSendTestDomainId] = useState<string>("");
  const [sendTestEmail, setSendTestEmail] = useState("");
  const [sendTestSubject, setSendTestSubject] = useState("");
  const [sendTestBrandId, setSendTestBrandId] = useState<string>("");
  const [sendTestLanguage, setSendTestLanguage] = useState("en");
  const [sendTestPromoCode, setSendTestPromoCode] = useState("");
  const [sendTestHeroImageUrl, setSendTestHeroImageUrl] = useState("");
  const [preFlightMode, setPreFlightMode] = useState(false);
  const [preFlightLanguages] = useState(["en", "pt_BR", "es", "de", "fr", "uk"]);
  const [searchQuery, setSearchQuery] = useState("");
  const [brandFilter, setBrandFilter] = useState("all");
  const [languageFilter, setLanguageFilter] = useState("all");
  const [previewTemplate, setPreviewTemplate] = useState<Template | null>(null);
  // Per-template send stats — populates a "X sent" badge on each card.
  // Stale-time 60s so flipping between tabs doesn't hammer the DB.
  const { data: sentCounts } = useQuery<Array<{
    templateId: number;
    totalSent: number;
    delivered: number;
    bounced: number;
    humanOpens: number;
    totalOpens: number;
    lastSentAt: string | null;
  }>>({
    queryKey: ["/api/templates/sent-counts"],
    staleTime: 60_000,
  });
  const sentByTpl = (sentCounts ?? []).reduce((acc, s) => {
    acc[s.templateId] = s;
    return acc;
  }, {} as Record<number, NonNullable<typeof sentCounts>[number]>);
  const [previewRenderedHtml, setPreviewRenderedHtml] = useState<string | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  
  // Cache for rendered template card previews
  const [cardPreviewCache, setCardPreviewCache] = useState<Record<number, string>>({});
  const [isImporting, setIsImporting] = useState(false);
  const [importSuccessData, setImportSuccessData] = useState<{
    templateName: string;
    languageCount: number;
    languages: string[];
    brandTagsFound: string[];
    brandTagsMissing: string[];
    brandName: string;
    translationTagCount: number;
  } | null>(null);
  
  // Render preview state
  const [renderPreviewOpen, setRenderPreviewOpen] = useState(false);
  const [renderPreviewTemplate, setRenderPreviewTemplate] = useState<Template | null>(null);
  
  // Delete confirmation state
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [templateToDelete, setTemplateToDelete] = useState<Template | null>(null);
  const [renderPreviewLanguage, setRenderPreviewLanguage] = useState("en");
  const [renderPreviewPromoCode, setRenderPreviewPromoCode] = useState("");
  const [renderPreviewHeroImageUrl, setRenderPreviewHeroImageUrl] = useState("");
  const [renderPreviewBrandId, setRenderPreviewBrandId] = useState<string>("");
  const [renderPreviewResult, setRenderPreviewResult] = useState<{
    success: boolean;
    rendered?: { subject: string; html: string; text: string };
    validation?: { passed: boolean; checks: Record<string, boolean>; emptyTranslationKeys?: string[] };
    brandAudit?: {
      name: string;
      primaryColor?: string;
      secondaryColor?: string;
      ctaColor?: string;
      logoUrl?: string;
      heroImageUrl?: string;
    };
  } | null>(null);
  const [isRenderingPreview, setIsRenderingPreview] = useState(false);
  
  const { toast } = useToast();

  // Export template as ZIP package
  const exportTemplateAsZip = async (template: Template) => {
    try {
      const zip = new JSZip();
      
      zip.file("master_blueprint.html", template.html || "");
      
      let brandAssets: Record<string, string | undefined> = {};
      let allBrandsData: Array<Record<string, string | undefined>> = [];
      
      try {
        const brandsResponse = await fetch("/api/brands");
        if (brandsResponse.ok) {
          const allBrands = await brandsResponse.json() as any[];
          allBrandsData = allBrands.map(b => ({
            name: b.name,
            hero_image_url: b.heroImageUrl || undefined,
            logo_url: b.logoUrl || undefined,
            footer_logo_url: b.footerLogoUrl || undefined,
            primary_color: b.primaryColor || undefined,
            secondary_color: b.secondaryColor || undefined,
            cta_color: b.ctaColor || undefined,
            website_url: b.websiteUrl || undefined,
            domain: b.domain || undefined,
          }));
          
          const primaryBrand = allBrands.find((b: any) => b.id === template.brandId) || allBrands[0];
          if (primaryBrand) {
            brandAssets = {
              heroImageUrl: primaryBrand.heroImageUrl,
              hero_image_url: primaryBrand.heroImageUrl,
              logoUrl: primaryBrand.logoUrl,
              logo_url: primaryBrand.logoUrl,
              footerLogoUrl: primaryBrand.footerLogoUrl,
              footer_logo_url: primaryBrand.footerLogoUrl,
              primaryColor: primaryBrand.primaryColor,
              primary_color: primaryBrand.primaryColor,
              secondaryColor: primaryBrand.secondaryColor,
              secondary_color: primaryBrand.secondaryColor,
              ctaColor: primaryBrand.ctaColor,
              cta_color: primaryBrand.ctaColor,
              websiteUrl: primaryBrand.websiteUrl,
              website_url: primaryBrand.websiteUrl,
            };
          }
        }
      } catch (e) {
        console.warn("Could not fetch brand data for export:", e);
      }
      
      const exportTranslations = template.translations as Record<string, Record<string, string>> || {
        en: {
          subject: template.subject,
        },
      };
      
      const brandHeroImages: Record<string, string> = {};
      for (const b of allBrandsData) {
        if (b.name && b.hero_image_url) {
          brandHeroImages[b.name] = b.hero_image_url;
        }
      }
      
      const translationsData = {
        mode: "universal",
        brand: {
          name: template.brand || "Default",
          language: template.language || "en",
          ...brandAssets,
        },
        available_brands: allBrandsData,
        brand_hero_images: brandHeroImages,
        template: {
          name: template.name,
          subject: template.subject,
          plainText: template.plainText || "",
          mainImageUrl: brandAssets.heroImageUrl,
        },
        translations: exportTranslations,
        exportedAt: new Date().toISOString(),
        version: template.version || 1,
      };
      
      zip.file("translations.json", JSON.stringify(translationsData, null, 2));
      
      // Generate and download
      const blob = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${template.name.replace(/[^a-zA-Z0-9]/g, "_")}_enterprise.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      
      toast({
        title: "Template exported",
        description: "Enterprise ZIP package downloaded successfully.",
      });
    } catch (error) {
      toast({
        title: "Export failed",
        description: "Failed to create ZIP package.",
        variant: "destructive",
      });
    }
  };

  // Import template from ZIP package
  const handleImportZip = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    
    // Validate file size (max 10MB)
    if (file.size > 10 * 1024 * 1024) {
      toast({
        title: "File too large",
        description: "ZIP file must be under 10MB.",
        variant: "destructive",
      });
      return;
    }
    
    setIsImporting(true);
    try {
      let zip: JSZip;
      try {
        zip = await JSZip.loadAsync(file);
      } catch {
        throw new Error("Invalid ZIP file format");
      }
      
      // Read and validate master_blueprint.html
      const htmlFile = zip.file("master_blueprint.html");
      if (!htmlFile) {
        throw new Error("master_blueprint.html not found in ZIP");
      }
      const html = await htmlFile.async("text");
      if (!html.trim()) {
        throw new Error("master_blueprint.html is empty");
      }
      
      // Read and validate translations.json
      const translationsFile = zip.file("translations.json");
      if (!translationsFile) {
        throw new Error("translations.json not found in ZIP");
      }
      
      let translationsData: Record<string, unknown>;
      try {
        translationsData = JSON.parse(await translationsFile.async("text"));
      } catch {
        throw new Error("Invalid JSON format in translations.json");
      }
      
      // Validate required structure
      if (typeof translationsData !== "object" || translationsData === null) {
        throw new Error("Invalid translations.json structure");
      }
      
      // Handle both standard and universal ZIP formats
      const isUniversalFormat = translationsData.mode === "universal";
      const availableBrands = translationsData.available_brands as Array<Record<string, string>> | undefined;
      
      // Extract brand data from either format
      let brandData = translationsData.brand as Record<string, string> | undefined;
      if (!brandData && availableBrands && availableBrands.length > 0) {
        // Universal format: use first available brand
        brandData = availableBrands[0];
      }
      
      const templateData = translationsData.template as Record<string, string> | undefined;
      const translationsContent = translationsData.translations as Record<string, Record<string, string>> | undefined;
      
      // Debug log the structure
      console.log("[Import] translations.json structure:", {
        isUniversalFormat,
        hasBrand: !!brandData,
        brandName: brandData?.name,
        hasTemplate: !!templateData,
        hasTranslations: !!translationsContent,
        translationLanguages: translationsContent ? Object.keys(translationsContent) : [],
        availableBrandsCount: availableBrands?.length || 0,
      });
      
      // Validate brand and translations objects exist
      if (!brandData && !translationsContent) {
        throw new Error("Invalid JSON structure: missing brand, available_brands, or translations object");
      }
      
      // Language verification: Ensure at least English (en) key exists
      if (translationsContent && !translationsContent.en) {
        throw new Error("Missing required 'en' (English) translation - English fallback is required");
      }
      
      // Variable scan: Ensure at least one {{ t.key }} tag exists (validates Enterprise template)
      const placeholderMatches = html.match(/\{\{\s*t\.(\w+)\s*\}\}/g);
      const translationTagCount = placeholderMatches?.length || 0;
      
      // Warn if no translation tags found (not a hard error, but unusual for Enterprise templates)
      if (translationTagCount === 0) {
        toast({
          title: "Import Notice",
          description: "No {{ t.key }} translation placeholders found. This may not be an Enterprise template.",
        });
      }
      
      // Check for missing translation keys
      if (placeholderMatches && translationsContent?.en) {
        const missingKeys: string[] = [];
        const uniqueKeys = Array.from(new Set(placeholderMatches.map(m => {
          const match = m.match(/t\.(\w+)/);
          return match ? match[1] : null;
        }).filter(Boolean)));
        
        for (const key of uniqueKeys) {
          if (key && !translationsContent.en[key]) {
            missingKeys.push(key);
          }
        }
        
        if (missingKeys.length > 0) {
          console.warn(`[Import Warning] Missing translation keys: ${missingKeys.join(", ")}`);
          toast({
            title: "Import Warning",
            description: `Template has ${missingKeys.length} translation placeholder(s) without English values: ${missingKeys.slice(0, 3).join(", ")}${missingKeys.length > 3 ? "..." : ""}`,
          });
        }
      }
      
      // Scan for brand tags in HTML
      const brandTags = ["{{brand.logo_url}}", "{{brand.cta_url}}", "{{brand.hero_image}}", "{{brand.primary_color}}", "{{brand.secondary_color}}", "{{brand.cta_color}}", "{{brand.footer_logo}}"];
      const foundBrandTags: string[] = [];
      const missingBrandTags: string[] = [];
      for (const tag of brandTags) {
        if (html.includes(tag) || html.includes(tag.replace(/\./g, "\\."))) {
          foundBrandTags.push(tag);
        } else {
          missingBrandTags.push(tag);
        }
      }
      
      // Collect language data
      const importedLanguages = translationsContent ? Object.keys(translationsContent) : [];
      // Handle both formats: template.name (standard) or template.title (universal)
      const templateName = templateData?.name || templateData?.title || "Imported Template";
      
      // Build per-brand hero image map from ZIP data
      // Sources: brand_hero_images (explicit map) > available_brands[].hero_image_url
      const zipBrandHeroImages: Record<string, string> = {};
      const zipBrandHeroMap = translationsData.brand_hero_images as Record<string, string> | undefined;
      if (zipBrandHeroMap) {
        for (const [bName, url] of Object.entries(zipBrandHeroMap)) {
          if (url) zipBrandHeroImages[bName] = url;
        }
      }
      if (availableBrands) {
        for (const ab of availableBrands) {
          const abName = ab.name;
          const abHero = ab.hero_image_url || ab.heroImageUrl;
          if (abName && abHero && !zipBrandHeroImages[abName]) {
            zipBrandHeroImages[abName] = abHero;
          }
        }
      }
      
      console.log("[Import] Per-brand hero images from ZIP:", zipBrandHeroImages);

      // Find or create brand with translations from ZIP
      let brandId: number | null = null;
      const brandName = brandData?.name || "";
      let brandsUpdatedCount = 0;
      
      // Helper: fuzzy match ZIP brand name to database brand name
      // Handles cases like "Europa777.com" matching "Europa777"
      const normalizeBrandName = (name: string): string => 
        name.replace(/\.com$|\.net$|\.org$/i, "").trim().toLowerCase();
      
      const findZipHeroForBrand = (dbBrandName: string): string | undefined => {
        const directMatch = zipBrandHeroImages[dbBrandName];
        if (directMatch) return directMatch;
        const normalizedDb = normalizeBrandName(dbBrandName);
        for (const [zipName, url] of Object.entries(zipBrandHeroImages)) {
          if (normalizeBrandName(zipName) === normalizedDb) return url;
        }
        return undefined;
      };
      
      if (translationsContent || Object.keys(zipBrandHeroImages).length > 0) {
        try {
          const brandsResponse = await fetch("/api/brands");
          const existingBrands = await brandsResponse.json() as { id: number; name: string; heroImageUrl?: string; translations?: unknown }[];
          
          // Remap zipBrandHeroImages keys to match database brand names (for template metadata)
          // This ensures brand_hero_images uses "Europa777" not "Europa777.com"
          const normalizedHeroImages: Record<string, string> = {};
          for (const existing of existingBrands) {
            const hero = findZipHeroForBrand(existing.name);
            if (hero) normalizedHeroImages[existing.name] = hero;
          }
          // Also keep any ZIP brands that didn't match existing DB brands (for future brand creation)
          for (const [zipName, url] of Object.entries(zipBrandHeroImages)) {
            const alreadyMapped = Object.values(normalizedHeroImages).includes(url);
            if (!alreadyMapped) normalizedHeroImages[zipName] = url;
          }
          // Replace the original map with normalized keys
          Object.keys(zipBrandHeroImages).forEach(k => delete zipBrandHeroImages[k]);
          Object.assign(zipBrandHeroImages, normalizedHeroImages);
          console.log("[Import] Normalized brand hero images:", zipBrandHeroImages);
          
          // Update hero images for ALL matching brands from the ZIP
          for (const existing of existingBrands) {
            const heroForBrand = findZipHeroForBrand(existing.name);
            if (heroForBrand && heroForBrand !== existing.heroImageUrl) {
              await apiRequest("PATCH", `/api/brands/${existing.id}`, {
                heroImageUrl: heroForBrand,
              });
              brandsUpdatedCount++;
              console.log(`[Import] Updated hero image for brand "${existing.name}": ${heroForBrand}`);
            }
          }
          
          // Primary brand matching (for translations and full brand update)
          if (brandName) {
            let existingBrand = existingBrands.find(b => b.name === brandName);
            if (!existingBrand) {
              existingBrand = existingBrands.find(b => 
                normalizeBrandName(brandName) === normalizeBrandName(b.name) ||
                brandName.toLowerCase().includes(b.name.toLowerCase()) || 
                b.name.toLowerCase().includes(brandName.toLowerCase())
              );
            }
            
            if (existingBrand) {
              brandId = existingBrand.id;
              const heroImage = zipBrandHeroImages[existingBrand.name] ||
                                brandData?.hero_image_url || brandData?.heroImageUrl || 
                                brandData?.main_image_url || brandData?.mainImageUrl ||
                                (templateData as Record<string, unknown>)?.hero_image_url as string ||
                                (templateData as Record<string, unknown>)?.main_image_url as string;
              if (translationsContent) {
                await apiRequest("PATCH", `/api/brands/${existingBrand.id}`, {
                  translations: translationsContent,
                  heroImageUrl: heroImage || undefined,
                  logoUrl: brandData?.logo_url || brandData?.logoUrl,
                  footerLogoUrl: brandData?.footer_logo_url || brandData?.footerLogoUrl,
                  primaryColor: brandData?.primary_color || brandData?.primaryColor,
                  secondaryColor: brandData?.secondary_color || brandData?.secondaryColor,
                  ctaColor: brandData?.cta_color || brandData?.ctaColor,
                });
              }
              toast({
                title: "Brand Updated",
                description: `Translations for ${importedLanguages.length} languages saved to brand "${brandName}"${brandsUpdatedCount > 0 ? ` + ${brandsUpdatedCount} brand hero images updated` : ""}`,
              });
            } else {
              const newBrandHeroImage = zipBrandHeroImages[brandName] ||
                                brandData?.hero_image_url || brandData?.heroImageUrl || 
                                brandData?.main_image_url || brandData?.mainImageUrl ||
                                (templateData as Record<string, unknown>)?.hero_image_url as string ||
                                (templateData as Record<string, unknown>)?.main_image_url as string;
              const createBrandResponse = await apiRequest("POST", "/api/brands", {
                name: brandName,
                domain: brandData?.domain || "",
                fromEmail: brandData?.from_email || brandData?.fromEmail || `noreply@${brandData?.domain || "example.com"}`,
                fromName: brandData?.from_name || brandData?.fromName || brandName,
                translations: translationsContent,
                heroImageUrl: newBrandHeroImage,
                logoUrl: brandData?.logo_url || brandData?.logoUrl,
                footerLogoUrl: brandData?.footer_logo_url || brandData?.footerLogoUrl,
                primaryColor: brandData?.primary_color || brandData?.primaryColor,
                secondaryColor: brandData?.secondary_color || brandData?.secondaryColor,
                ctaColor: brandData?.cta_color || brandData?.ctaColor,
              });
              const newBrand = await createBrandResponse.json();
              brandId = newBrand.id;
              queryClient.invalidateQueries({ queryKey: ["/api/brands"] });
              toast({
                title: "Brand Created",
                description: `New brand "${brandName}" created with ${importedLanguages.length} language translations`,
              });
            }
          } else if (brandsUpdatedCount > 0) {
            toast({
              title: "Brand Hero Images Updated",
              description: `${brandsUpdatedCount} brand(s) updated with hero images from ZIP`,
            });
          }
        } catch (brandError) {
          console.error("Error managing brand during import:", brandError);
        }
      }
      
      // Extract main_image_url from ZIP for hero image fallback (global default)
      const mainImageUrl = 
        (templateData as Record<string, unknown>)?.mainImageUrl as string ||
        (templateData as Record<string, unknown>)?.main_image_url as string ||
        (templateData as Record<string, unknown>)?.heroImageUrl as string ||
        (templateData as Record<string, unknown>)?.hero_image_url as string ||
        brandData?.mainImageUrl ||
        brandData?.main_image_url ||
        brandData?.heroImageUrl ||
        brandData?.hero_image_url ||
        undefined;
      
      // Create new template from imported data with per-brand hero image map
      const newTemplate: InsertTemplate = {
        name: `${templateName} (Imported)`,
        brand: brandName,
        brandId: brandId,
        language: brandData?.language || "en",
        subject: templateData?.subject || translationsContent?.en?.subject || "Imported Template",
        html: html,
        plainText: templateData?.plainText || htmlToPlainText(html),
        translations: translationsContent || undefined,
        metadata: {
          main_image_url: mainImageUrl || undefined,
          brand_hero_images: Object.keys(zipBrandHeroImages).length > 0 ? zipBrandHeroImages : undefined,
          imported_at: new Date().toISOString(),
        },
      };
      
      if (mainImageUrl) {
        console.log(`[Import] Template main_image_url (global fallback): ${mainImageUrl}`);
      }
      console.log(`[Import] Template brand_hero_images: ${JSON.stringify(zipBrandHeroImages)}`);
      
      // Save to database
      await apiRequest("POST", "/api/templates", newTemplate);
      queryClient.invalidateQueries({ queryKey: ["/api/templates"] });
      
      setImportDialogOpen(false);
      
      // Show success modal with detailed results
      setImportSuccessData({
        templateName,
        languageCount: importedLanguages.length,
        languages: importedLanguages,
        brandTagsFound: foundBrandTags,
        brandTagsMissing: missingBrandTags,
        brandName: brandData?.name || "Not specified",
        translationTagCount,
      });
    } catch (error) {
      toast({
        title: "Import failed",
        description: error instanceof Error ? error.message : "Failed to import ZIP package.",
        variant: "destructive",
      });
    } finally {
      setIsImporting(false);
      event.target.value = "";
    }
  };

  const { data: templates, isLoading } = useQuery<Template[]>({
    queryKey: ["/api/templates"],
  });

  const { data: nodes } = useQuery<Node[]>({
    queryKey: ["/api/nodes"],
  });

  const { data: domains } = useQuery<SendingDomain[]>({
    queryKey: ["/api/domains"],
  });

  const { data: brands } = useQuery<{ id: number; name: string; logoUrl?: string; heroImageUrl?: string; translations?: Record<string, Record<string, string>> }[]>({
    queryKey: ["/api/brands"],
  });

  // Find default brand (Brasil777 or first available)
  const defaultBrand = brands?.find(b => b.name.toLowerCase().includes("brasil")) || brands?.[0];

  const form = useForm<TemplateFormValues>({
    resolver: zodResolver(templateFormSchema),
    defaultValues: {
      name: "",
      brand: "",
      language: "en",
      subject: "",
      html: "",
      plainText: "",
    },
  });

  const createMutation = useMutation({
    mutationFn: (data: InsertTemplate) => apiRequest("POST", "/api/templates", data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/templates"] });
      setIsOpen(false);
      form.reset();
      toast({
        title: "Template created",
        description: "The template has been created successfully.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Error",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, ...data }: { id: number } & Partial<InsertTemplate>) =>
      apiRequest("PATCH", `/api/templates/${id}`, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/templates"] });
      setEditingTemplate(null);
      form.reset();
      toast({
        title: "Template updated",
        description: "The template has been updated successfully.",
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/templates/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/templates"] });
      setDeleteConfirmOpen(false);
      setTemplateToDelete(null);
      toast({
        title: "Template deleted",
        description: "The template has been deleted.",
      });
    },
  });
  
  const openDeleteConfirm = (template: Template) => {
    setTemplateToDelete(template);
    setDeleteConfirmOpen(true);
  };
  
  const confirmDelete = () => {
    if (templateToDelete) {
      deleteMutation.mutate(templateToDelete.id);
    }
  };

  const duplicateMutation = useMutation({
    mutationFn: (template: Template) =>
      apiRequest("POST", "/api/templates", {
        name: `${template.name} (Copy)`,
        brand: template.brand,
        language: template.language,
        subject: template.subject,
        html: template.html,
        plainText: template.plainText,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/templates"] });
      toast({
        title: "Template duplicated",
        description: "The template has been duplicated.",
      });
    },
  });

  const sendTestMutation = useMutation({
    mutationFn: (data: { 
      templateId: number; 
      nodeId: number; 
      domainId: number; 
      toEmail: string; 
      subject?: string;
      brandId?: number;
      language?: string;
      promoCode?: string;
      heroImageUrl?: string;
    }) =>
      apiRequest("POST", `/api/templates/${data.templateId}/send-test`, {
        nodeId: data.nodeId,
        domainId: data.domainId,
        toEmail: data.toEmail,
        subject: data.subject,
        brandId: data.brandId,
        language: data.language,
        promoCode: data.promoCode,
        heroImageUrl: data.heroImageUrl,
      }),
    onSuccess: () => {
      setSendTestOpen(false);
      setSendTestTemplate(null);
      setSendTestNodeId("");
      setSendTestDomainId("");
      setSendTestEmail("");
      setSendTestSubject("");
      setSendTestBrandId("");
      setSendTestLanguage("en");
      setSendTestPromoCode("");
      setSendTestHeroImageUrl("");
      toast({
        title: "Test email sent",
        description: "The test email has been sent successfully.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Failed to send test email",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const openSendTestDialog = (template: Template) => {
    setSendTestTemplate(template);
    setSendTestSubject(template.subject || "");
    // Set brand: use template's brand or default to Brasil777
    const templateBrandId = template.brandId?.toString() || "";
    setSendTestBrandId(templateBrandId || defaultBrand?.id.toString() || "");
    setSendTestLanguage(template.language || "en");
    setSendTestPromoCode("");
    setSendTestHeroImageUrl("");
    setSendTestOpen(true);
  };

  const handleSendTest = async () => {
    if (!sendTestTemplate || !sendTestNodeId || !sendTestDomainId || !sendTestEmail) {
      toast({
        title: "Missing required fields",
        description: "Please fill in all required fields.",
        variant: "destructive",
      });
      return;
    }
    
    // Use selected brand or fallback to default
    const effectiveBrandId = sendTestBrandId ? parseInt(sendTestBrandId, 10) : defaultBrand?.id;
    
    if (preFlightMode) {
      // Pre-Flight Mode: Send one test email per language
      toast({
        title: "Pre-Flight Test Started",
        description: `Sending ${preFlightLanguages.length} test emails (one per language)...`,
      });
      
      for (const lang of preFlightLanguages) {
        try {
          await apiRequest("POST", `/api/templates/${sendTestTemplate.id}/send-test`, {
            nodeId: parseInt(sendTestNodeId, 10),
            domainId: parseInt(sendTestDomainId, 10),
            toEmail: sendTestEmail,
            subject: `TEST [${lang.toUpperCase()}] - ${sendTestTemplate.subject || "Template Test"}`,
            language: lang,
            brandId: effectiveBrandId,
            promoCode: sendTestPromoCode || undefined,
            heroImageUrl: sendTestHeroImageUrl || undefined,
          });
          await new Promise(resolve => setTimeout(resolve, 1000)); // 1 second pause between sends
        } catch (error) {
          console.error(`Failed to send ${lang} test:`, error);
        }
      }
      
      setSendTestOpen(false);
      setSendTestTemplate(null);
      setSendTestNodeId("");
      setSendTestDomainId("");
      setSendTestEmail("");
      setSendTestSubject("");
      setSendTestBrandId("");
      setSendTestLanguage("en");
      setSendTestPromoCode("");
      setSendTestHeroImageUrl("");
      setPreFlightMode(false);
      toast({
        title: "Pre-Flight Test Complete",
        description: `Sent ${preFlightLanguages.length} language versions. Check your inbox!`,
      });
    } else {
      sendTestMutation.mutate({
        templateId: sendTestTemplate.id,
        nodeId: parseInt(sendTestNodeId, 10),
        domainId: parseInt(sendTestDomainId, 10),
        toEmail: sendTestEmail,
        subject: sendTestSubject || undefined,
        brandId: effectiveBrandId,
        language: sendTestLanguage,
        promoCode: sendTestPromoCode || undefined,
        heroImageUrl: sendTestHeroImageUrl || undefined,
      });
    }
  };

  // Language code to human-readable name mapping
  const languageNames: Record<string, string> = {
    en: "English",
    pt_BR: "Portuguese (BR)",
    es: "Spanish",
    de: "German",
    fr: "French",
    uk: "Ukrainian",
    ru: "Russian",
    ro: "Romanian",
    pl: "Polish",
    it: "Italian",
    tr: "Turkish",
    nl: "Dutch",
  };

  // Get available languages from template or selected brand
  const getAvailableLanguages = (): string[] => {
    // Priority 1: Template's own translations (from ZIP import)
    const templateTranslations = renderPreviewTemplate?.translations as Record<string, Record<string, string>> | undefined;
    if (templateTranslations && Object.keys(templateTranslations).length > 0) {
      return Object.keys(templateTranslations);
    }
    
    // Priority 2: Selected brand's translations
    const selectedBrand = brands?.find(b => b.id.toString() === renderPreviewBrandId);
    if (selectedBrand?.translations && Object.keys(selectedBrand.translations).length > 0) {
      return Object.keys(selectedBrand.translations);
    }
    
    // Fallback: Return default language list
    return ["en", "pt_BR", "es", "de", "fr", "uk", "ru", "ro"];
  };

  // Open render preview dialog
  const openRenderPreview = (template: Template) => {
    setRenderPreviewTemplate(template);
    setRenderPreviewLanguage(template.language || "en");
    setRenderPreviewPromoCode("");
    setRenderPreviewHeroImageUrl("");
    // Set brand: use template's brand or default to Brasil777
    const templateBrandId = template.brandId?.toString() || "";
    setRenderPreviewBrandId(templateBrandId || defaultBrand?.id.toString() || "");
    setRenderPreviewResult(null);
    setRenderPreviewOpen(true);
  };

  // Handle render preview request
  const handleRenderPreview = async () => {
    if (!renderPreviewTemplate) return;
    
    setIsRenderingPreview(true);
    try {
      // Use selected brand or fallback to default
      const effectiveBrandId = renderPreviewBrandId ? parseInt(renderPreviewBrandId, 10) : defaultBrand?.id;
      const response = await apiRequest("POST", `/api/templates/${renderPreviewTemplate.id}/render-preview`, {
        brandId: effectiveBrandId,
        language: renderPreviewLanguage,
        promoCode: renderPreviewPromoCode || undefined,
        heroImageUrl: renderPreviewHeroImageUrl || undefined,
      });
      const result = await response.json();
      setRenderPreviewResult(result);
    } catch (error) {
      console.error("Error rendering preview:", error);
      toast({
        title: "Render Preview Failed",
        description: "Failed to render template preview. Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsRenderingPreview(false);
    }
  };

  // Auto-render on initial dialog open
  useEffect(() => {
    if (renderPreviewOpen && renderPreviewTemplate && renderPreviewBrandId) {
      // Small delay to ensure state is fully set
      const timer = setTimeout(() => {
        handleRenderPreview();
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [renderPreviewOpen]);

  // Auto-update preview when brand/language/promo/hero changes (Brand Switcher logic)
  useEffect(() => {
    // Only auto-render if dialog is open, we have a template, and initial render is done
    if (!renderPreviewOpen || !renderPreviewTemplate || !renderPreviewResult) return;
    
    // Debounce to avoid too many API calls during rapid selection changes
    const debounceTimer = setTimeout(() => {
      handleRenderPreview();
    }, 300);
    
    return () => clearTimeout(debounceTimer);
  }, [renderPreviewBrandId, renderPreviewLanguage, renderPreviewPromoCode, renderPreviewHeroImageUrl]);

  // Load rendered previews for template cards (for proper thumbnail display)
  useEffect(() => {
    if (!templates || templates.length === 0) return;
    
    // Fetch rendered previews for templates not yet cached
    const loadRenderedPreviews = async () => {
      for (const template of templates) {
        if (cardPreviewCache[template.id]) continue; // Already cached
        
        try {
          const response = await apiRequest("POST", `/api/templates/${template.id}/render-preview`, {
            brandId: template.brandId,
            language: template.language || "en",
          });
          const result = await response.json();
          if (result.success && result.rendered?.html) {
            setCardPreviewCache(prev => ({
              ...prev,
              [template.id]: result.rendered.html
            }));
          }
        } catch (error) {
          // Silently fail for card previews, fallback to raw HTML
          console.error(`Failed to load preview for template ${template.id}:`, error);
        }
      }
    };
    
    loadRenderedPreviews();
  }, [templates]);

  // Open preview with auto-rendering through injection engine
  const openPreviewWithRender = async (template: Template) => {
    setPreviewTemplate(template);
    setPreviewRenderedHtml(null);
    setIsPreviewLoading(true);
    
    try {
      const response = await apiRequest("POST", `/api/templates/${template.id}/render-preview`, {
        brandId: template.brandId,
        language: template.language || "en",
      });
      const result = await response.json();
      if (result.success && result.rendered?.html) {
        setPreviewRenderedHtml(result.rendered.html);
      } else {
        // Fallback to raw HTML if rendering fails
        setPreviewRenderedHtml(template.html || "");
      }
    } catch (error) {
      console.error("Error rendering preview:", error);
      // Fallback to raw HTML
      setPreviewRenderedHtml(template.html || "");
    } finally {
      setIsPreviewLoading(false);
    }
  };

  const activeNodes = nodes?.filter(n => n.status === "active") || [];
  const verifiedDomains = domains?.filter(d => d.spfStatus === "verified" || d.dkimStatus === "verified") || [];

  const uniqueBrands = Array.from(new Set(templates?.map(t => t.brand).filter(Boolean) || []));
  const uniqueLanguages = Array.from(new Set(templates?.map(t => t.language || "en") || []));

  const filteredTemplates = templates?.filter(t => {
    const matchesSearch = !searchQuery || 
      t.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      t.subject?.toLowerCase().includes(searchQuery.toLowerCase()) ||
      t.brand?.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesBrand = brandFilter === "all" || t.brand === brandFilter;
    const matchesLanguage = languageFilter === "all" || t.language === languageFilter;
    return matchesSearch && matchesBrand && matchesLanguage;
  }) || [];

  const onSubmit = (data: TemplateFormValues) => {
    if (editingTemplate) {
      updateMutation.mutate({ id: editingTemplate.id, ...data });
    } else {
      createMutation.mutate(data as InsertTemplate);
    }
  };

  const openEditDialog = (template: Template) => {
    setEditingTemplate(template);
    form.reset({
      name: template.name,
      brand: template.brand || "",
      language: template.language || "en",
      subject: template.subject || "",
      html: template.html || "",
      plainText: template.plainText || "",
    });
  };

  const closeDialog = () => {
    setIsOpen(false);
    setEditingTemplate(null);
    form.reset();
  };

  if (isLoading) {
    return (
      <div className="space-y-6 p-6">
        <PageHeader title="Templates" description="Manage your email templates" />
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i}>
              <CardHeader>
                <Skeleton className="h-5 w-32" />
              </CardHeader>
              <CardContent>
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-3/4 mt-2" />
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
        title="Templates"
        description="Create and manage your email templates"
        actions={
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => setImportDialogOpen(true)} data-testid="button-import-template">
              <Upload className="h-4 w-4 mr-2" />
              Import ZIP
            </Button>
            <Dialog open={isOpen || !!editingTemplate} onOpenChange={(open) => !open && closeDialog()}>
              <DialogTrigger asChild>
                <Button onClick={() => setIsOpen(true)} data-testid="button-create-template">
                  <Plus className="h-4 w-4 mr-2" />
                  Create Template
                </Button>
              </DialogTrigger>
            <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>{editingTemplate ? "Edit Template" : "Create Template"}</DialogTitle>
                <DialogDescription>
                  {editingTemplate
                    ? "Update your email template"
                    : "Design a new email template"}
                </DialogDescription>
              </DialogHeader>
              <Form {...form}>
                <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="name"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Template Name</FormLabel>
                          <FormControl>
                            <Input placeholder="Welcome Email" {...field} data-testid="input-template-name" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="brand"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Brand (Optional)</FormLabel>
                          <FormControl>
                            <Input placeholder="Acme Corp" {...field} data-testid="input-template-brand" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-4">
                    <FormField
                      control={form.control}
                      name="subject"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Default Subject</FormLabel>
                          <FormControl>
                            <Input placeholder="Welcome to our platform!" {...field} data-testid="input-template-subject" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="language"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>Language</FormLabel>
                          <Select onValueChange={field.onChange} defaultValue={field.value}>
                            <FormControl>
                              <SelectTrigger data-testid="select-template-language">
                                <SelectValue />
                              </SelectTrigger>
                            </FormControl>
                            <SelectContent>
                              <SelectItem value="en">English</SelectItem>
                              <SelectItem value="es">Spanish</SelectItem>
                              <SelectItem value="fr">French</SelectItem>
                              <SelectItem value="de">German</SelectItem>
                              <SelectItem value="pt">Portuguese</SelectItem>
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                  <FormField
                    control={form.control}
                    name="html"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>HTML Content</FormLabel>
                        <FormControl>
                          <Textarea
                            placeholder="<html>...</html>"
                            className="min-h-[200px] font-mono text-sm"
                            {...field}
                            data-testid="textarea-template-html"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <FormField
                    control={form.control}
                    name="plainText"
                    render={({ field }) => (
                      <FormItem>
                        <div className="flex items-center justify-between">
                          <FormLabel>Plain Text (Optional)</FormLabel>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              const htmlContent = form.getValues("html");
                              if (htmlContent) {
                                const plainText = htmlToPlainText(htmlContent);
                                form.setValue("plainText", plainText);
                              }
                            }}
                            data-testid="button-generate-plain-text"
                          >
                            <Wand2 className="h-3 w-3 mr-1" />
                            Generate from HTML
                          </Button>
                        </div>
                        <FormControl>
                          <Textarea
                            placeholder="Plain text version..."
                            className="min-h-[100px]"
                            {...field}
                            data-testid="textarea-template-plain"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={closeDialog}>
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      disabled={createMutation.isPending || updateMutation.isPending}
                      data-testid="button-submit-template"
                    >
                      {createMutation.isPending || updateMutation.isPending
                        ? "Saving..."
                        : editingTemplate
                        ? "Update Template"
                        : "Create Template"}
                    </Button>
                  </DialogFooter>
                </form>
              </Form>
            </DialogContent>
          </Dialog>
          </div>
        }
      />

      {/* Search and Filters */}
      <div className="flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search templates by title or content..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-10"
            data-testid="input-search-templates"
          />
        </div>
        <div className="flex items-center gap-3">
          <Select value={brandFilter} onValueChange={setBrandFilter}>
            <SelectTrigger className="w-[150px]" data-testid="select-filter-brand">
              <SelectValue placeholder="All Brands" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Brands</SelectItem>
              {uniqueBrands.map((brand) => (
                <SelectItem key={brand} value={brand as string}>{brand}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={languageFilter} onValueChange={setLanguageFilter}>
            <SelectTrigger className="w-[150px]" data-testid="select-filter-language">
              <SelectValue placeholder="All Languages" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Languages</SelectItem>
              {uniqueLanguages.map((lang) => (
                <SelectItem key={lang} value={lang}>{languageNames[lang] || lang.toUpperCase()}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="text-sm text-muted-foreground">
            {filteredTemplates.length} template{filteredTemplates.length !== 1 ? "s" : ""}
          </span>
        </div>
      </div>

      {!templates || templates.length === 0 ? (
        <EmptyState
          icon={<FileText className="h-8 w-8 text-muted-foreground" />}
          title="No templates yet"
          description="Create your first email template to get started with campaigns."
          action={{
            label: "Create Template",
            onClick: () => setIsOpen(true),
          }}
        />
      ) : filteredTemplates.length === 0 ? (
        <EmptyState
          icon={<Search className="h-8 w-8 text-muted-foreground" />}
          title="No templates found"
          description="Try adjusting your search or filters."
        />
      ) : (
        <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {filteredTemplates.map((template) => (
            <Card key={template.id} className="overflow-hidden hover-elevate group" data-testid={`card-template-${template.id}`}>
              {/* Visual Preview - uses rendered preview if available */}
              <div className="relative h-40 bg-muted overflow-hidden border-b">
                {(cardPreviewCache[template.id] || template.html) ? (
                  <iframe
                    srcDoc={cardPreviewCache[template.id] || template.html || ""}
                    className="w-full h-full pointer-events-none scale-[0.5] origin-top-left"
                    style={{ width: "200%", height: "200%" }}
                    title={template.name}
                    sandbox=""
                  />
                ) : (
                  <div className="flex items-center justify-center h-full">
                    <FileText className="h-12 w-12 text-muted-foreground/30" />
                  </div>
                )}
                {/* Language Badge */}
                <span className="absolute top-2 right-2 px-2 py-0.5 bg-primary/90 text-primary-foreground text-xs font-medium rounded">
                  {languageNames[template.language || "en"] || template.language?.toUpperCase()}
                </span>
                {/* Preview Button on Hover */}
                <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                  <Button variant="secondary" size="sm" onClick={() => openPreviewWithRender(template)}>
                    <Eye className="h-4 w-4 mr-2" />
                    Preview
                  </Button>
                </div>
              </div>

              <CardContent className="pt-4 pb-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <h3 className="font-semibold text-sm truncate">{template.name}</h3>
                    <p className="text-xs text-muted-foreground truncate mt-0.5">{template.subject}</p>
                    {/* Per-template send roll-up: total sent / human opens / last send. */}
                    {(() => {
                      const s = sentByTpl[template.id];
                      if (!s || s.totalSent === 0) {
                        return (
                          <p className="text-xs text-muted-foreground/70 mt-1" data-testid={`text-sent-${template.id}`}>
                            Not yet sent
                          </p>
                        );
                      }
                      const openRate = s.delivered > 0 ? ((s.humanOpens / s.delivered) * 100).toFixed(1) : "0.0";
                      const last = s.lastSentAt ? new Date(s.lastSentAt) : null;
                      const lastTxt = last
                        ? last.toLocaleDateString(undefined, { month: "short", day: "numeric" })
                        : "—";
                      return (
                        <p
                          className="text-xs text-muted-foreground mt-1 tabular-nums"
                          data-testid={`text-sent-${template.id}`}
                          title={`Sent ${s.totalSent.toLocaleString()} · Delivered ${s.delivered.toLocaleString()} · Bounced ${s.bounced.toLocaleString()} · Human opens ${s.humanOpens.toLocaleString()}`}
                        >
                          {s.totalSent.toLocaleString()} sent · {openRate}% open · last {lastTxt}
                        </p>
                      );
                    })()}
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" data-testid={`button-template-actions-${template.id}`}>
                        <MoreHorizontal className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => openRenderPreview(template)}>
                        <Eye className="h-4 w-4 mr-2" />
                        Render Preview
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => openSendTestDialog(template)}>
                        <Send className="h-4 w-4 mr-2" />
                        Send Test
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => openEditDialog(template)}>
                        <Edit className="h-4 w-4 mr-2" />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => duplicateMutation.mutate(template)}>
                        <Copy className="h-4 w-4 mr-2" />
                        Duplicate
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => exportTemplateAsZip(template)}>
                        <Download className="h-4 w-4 mr-2" />
                        Export ZIP
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => openDeleteConfirm(template)} className="text-destructive">
                        <Trash2 className="h-4 w-4 mr-2" />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>

                {/* Brand & Segment Tags */}
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {template.brand && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-500/10 text-blue-600 dark:text-blue-400 text-xs rounded-full">
                      <FileText className="h-3 w-3" />
                      {template.brand}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-green-500/10 text-green-600 dark:text-green-400 text-xs rounded-full">
                    <Users className="h-3 w-3" />
                    active_players
                  </span>
                </div>
              </CardContent>

              <CardFooter className="border-t pt-3 pb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Button variant="outline" size="sm" onClick={() => openEditDialog(template)} data-testid={`button-edit-${template.id}`}>
                    <Edit className="h-3 w-3 mr-1" />
                    Edit
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => duplicateMutation.mutate(template)}>
                    <Copy className="h-3 w-3" />
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openPreviewWithRender(template)}>
                    <Code className="h-3 w-3" />
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => openSendTestDialog(template)}>
                    <Send className="h-3 w-3" />
                  </Button>
                </div>
                <span className="text-[10px] text-muted-foreground">v{template.version || 1}</span>
              </CardFooter>
            </Card>
          ))}
        </div>
      )}

      {/* Send Test Email Dialog */}
      <Dialog open={sendTestOpen} onOpenChange={(open) => {
        if (!open) {
          setSendTestOpen(false);
          setSendTestTemplate(null);
          setSendTestNodeId("");
          setSendTestDomainId("");
          setSendTestEmail("");
          setSendTestSubject("");
        }
      }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Send Test Email</DialogTitle>
            <DialogDescription>
              Send a test email using template "{sendTestTemplate?.name}"
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">Node</label>
              <Select value={sendTestNodeId} onValueChange={setSendTestNodeId}>
                <SelectTrigger data-testid="select-send-test-node">
                  <SelectValue placeholder="Select sending node" />
                </SelectTrigger>
                <SelectContent>
                  {activeNodes.map((node) => (
                    <SelectItem key={node.id} value={node.id.toString()}>
                      {node.name} ({node.type})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Domain</label>
              <Select value={sendTestDomainId} onValueChange={setSendTestDomainId}>
                <SelectTrigger data-testid="select-send-test-domain">
                  <SelectValue placeholder="Select sending domain" />
                </SelectTrigger>
                <SelectContent>
                  {verifiedDomains.map((domain) => (
                    <SelectItem key={domain.id} value={domain.id.toString()}>
                      {domain.domain}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Recipient Email</label>
              <Input
                type="email"
                placeholder="test@example.com"
                value={sendTestEmail}
                onChange={(e) => setSendTestEmail(e.target.value)}
                data-testid="input-send-test-email"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Subject (optional override)</label>
              <Input
                placeholder={sendTestTemplate?.subject || "Template subject"}
                value={sendTestSubject}
                onChange={(e) => setSendTestSubject(e.target.value)}
                data-testid="input-send-test-subject"
                disabled={preFlightMode}
              />
            </div>
            
            {/* Brand Selector */}
            <div className="space-y-2">
              <label className="text-sm font-medium">Brand</label>
              <Select value={sendTestBrandId} onValueChange={setSendTestBrandId}>
                <SelectTrigger data-testid="select-send-test-brand">
                  <SelectValue placeholder="Select brand for injection" />
                </SelectTrigger>
                <SelectContent>
                  {brands?.map((brand) => (
                    <SelectItem key={brand.id} value={brand.id.toString()}>
                      {brand.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Brand assets and translations will be injected</p>
            </div>
            
            {/* Language Selector */}
            <div className="space-y-2">
              <label className="text-sm font-medium">Language</label>
              <Select value={sendTestLanguage} onValueChange={setSendTestLanguage} disabled={preFlightMode}>
                <SelectTrigger data-testid="select-send-test-language">
                  <SelectValue placeholder="Select language" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="en">English (EN)</SelectItem>
                  <SelectItem value="pt_BR">Portuguese (PT_BR)</SelectItem>
                  <SelectItem value="es">Spanish (ES)</SelectItem>
                  <SelectItem value="de">German (DE)</SelectItem>
                  <SelectItem value="fr">French (FR)</SelectItem>
                  <SelectItem value="uk">Ukrainian (UK)</SelectItem>
                  <SelectItem value="ru">Russian (RU)</SelectItem>
                  <SelectItem value="ro">Romanian (RO)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            
            {/* Optional: Promo Code and Hero Image */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium">Promo Code</label>
                <Input
                  placeholder="BONUS100"
                  value={sendTestPromoCode}
                  onChange={(e) => setSendTestPromoCode(e.target.value)}
                  data-testid="input-send-test-promo"
                  className="h-8 text-sm"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium">Hero Image URL</label>
                <Input
                  placeholder="https://..."
                  value={sendTestHeroImageUrl}
                  onChange={(e) => setSendTestHeroImageUrl(e.target.value)}
                  data-testid="input-send-test-hero"
                  className="h-8 text-sm"
                />
              </div>
            </div>
            
            <div className="pt-2 border-t">
              <div className="flex items-center justify-between p-3 bg-muted rounded-lg">
                <div>
                  <label htmlFor="preflight-switch" className="text-sm font-medium cursor-pointer" data-testid="label-preflight-mode">
                    Pre-Flight Test Mode
                  </label>
                  <p className="text-xs text-muted-foreground" data-testid="text-preflight-description">
                    Send {preFlightLanguages.length} test emails (one per language) for inbox verification
                  </p>
                </div>
                <Switch
                  id="preflight-switch"
                  checked={preFlightMode}
                  onCheckedChange={setPreFlightMode}
                  data-testid="switch-preflight-mode"
                />
              </div>
              {preFlightMode && (
                <div className="mt-2 p-2 bg-primary/10 rounded text-xs" data-testid="container-preflight-languages">
                  <p className="font-medium text-primary mb-1">Languages to test:</p>
                  <div className="flex flex-wrap gap-1">
                    {preFlightLanguages.map(lang => (
                      <span key={lang} className="px-2 py-0.5 bg-background rounded text-xs" data-testid={`tag-language-${lang}`}>
                        {lang.toUpperCase()}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setSendTestOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={handleSendTest}
              disabled={sendTestMutation.isPending || !sendTestNodeId || !sendTestDomainId || !sendTestEmail}
              data-testid="button-submit-send-test"
            >
              {sendTestMutation.isPending 
                ? "Sending..." 
                : preFlightMode 
                  ? `Pre-Flight (${preFlightLanguages.length} emails)`
                  : "Send Test"
              }
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* HTML Preview Dialog - Auto-Rendered */}
      <Dialog open={!!previewTemplate} onOpenChange={(open) => {
        if (!open) {
          setPreviewTemplate(null);
          setPreviewRenderedHtml(null);
        }
      }}>
        <DialogContent className="max-w-4xl max-h-[90vh]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {previewTemplate?.name}
              {isPreviewLoading && (
                <span className="text-xs text-muted-foreground font-normal">(Rendering...)</span>
              )}
            </DialogTitle>
            <DialogDescription>
              {previewTemplate?.subject}
            </DialogDescription>
          </DialogHeader>
          <div className="border rounded-lg overflow-hidden bg-white" style={{ height: "60vh" }}>
            {isPreviewLoading ? (
              <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-3">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
                <p className="text-sm">Rendering template through injection engine...</p>
              </div>
            ) : previewRenderedHtml ? (
              <iframe
                srcDoc={previewRenderedHtml}
                className="w-full h-full"
                title="Email Preview"
                sandbox=""
              />
            ) : previewTemplate?.html ? (
              <iframe
                srcDoc={previewTemplate.html}
                className="w-full h-full"
                title="Email Preview"
                sandbox=""
              />
            ) : null}
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => {
              setPreviewTemplate(null);
              setPreviewRenderedHtml(null);
            }}>
              Close
            </Button>
            <Button variant="outline" onClick={() => {
              if (previewTemplate) {
                openRenderPreview(previewTemplate);
                setPreviewTemplate(null);
                setPreviewRenderedHtml(null);
              }
            }}>
              <Eye className="h-4 w-4 mr-2" />
              Advanced Preview
            </Button>
            <Button onClick={() => {
              if (previewTemplate) {
                openEditDialog(previewTemplate);
                setPreviewTemplate(null);
                setPreviewRenderedHtml(null);
              }
            }}>
              <Edit className="h-4 w-4 mr-2" />
              Edit Template
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Render Preview Dialog - Enterprise Validation */}
      <Dialog open={renderPreviewOpen} onOpenChange={(open) => {
        if (!open) {
          setRenderPreviewOpen(false);
          setRenderPreviewTemplate(null);
          setRenderPreviewResult(null);
        }
      }}>
        <DialogContent className="max-w-5xl max-h-[95vh]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Eye className="h-5 w-5" />
              Render Preview - {renderPreviewTemplate?.name}
            </DialogTitle>
            <DialogDescription>
              Test template rendering with the Universal Injection Engine. Verify all placeholders are replaced correctly before going live.
            </DialogDescription>
          </DialogHeader>
          
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Controls */}
            <div className="space-y-4">
              {/* Brand Selector */}
              <div className="space-y-2">
                <Label>Brand</Label>
                <Select value={renderPreviewBrandId} onValueChange={setRenderPreviewBrandId}>
                  <SelectTrigger data-testid="select-render-brand">
                    <SelectValue placeholder="Select brand" />
                  </SelectTrigger>
                  <SelectContent>
                    {brands?.map((brand) => (
                      <SelectItem key={brand.id} value={brand.id.toString()}>
                        {brand.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">Brand assets and translations</p>
              </div>
              
              <div className="space-y-2">
                <Label>Language ({getAvailableLanguages().length} available)</Label>
                <Select value={renderPreviewLanguage} onValueChange={setRenderPreviewLanguage}>
                  <SelectTrigger data-testid="select-render-language">
                    <SelectValue placeholder="Select language" />
                  </SelectTrigger>
                  <SelectContent>
                    {getAvailableLanguages().map((langCode) => (
                      <SelectItem key={langCode} value={langCode}>
                        {languageNames[langCode] || langCode}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              
              <div className="space-y-2">
                <Label>Promo Code (optional)</Label>
                <Input
                  placeholder="e.g., BONUS200"
                  value={renderPreviewPromoCode}
                  onChange={(e) => setRenderPreviewPromoCode(e.target.value)}
                  data-testid="input-render-promo-code"
                />
              </div>
              
              <div className="space-y-2">
                <Label>Hero Image URL (optional)</Label>
                <Input
                  placeholder="https://example.com/eagle-banner.webp"
                  value={renderPreviewHeroImageUrl}
                  onChange={(e) => setRenderPreviewHeroImageUrl(e.target.value)}
                  data-testid="input-render-hero-image"
                />
                <p className="text-xs text-muted-foreground">Override the brand's default hero image</p>
              </div>
              
              <Button 
                onClick={handleRenderPreview}
                disabled={isRenderingPreview}
                className="w-full"
                data-testid="button-run-render-preview"
              >
                {isRenderingPreview ? "Rendering..." : "Run Render Preview"}
              </Button>
              
              {/* Brand Audit Info */}
              {renderPreviewResult?.brandAudit && (
                <div className="space-y-3 p-3 bg-blue-50 dark:bg-blue-950/30 rounded-lg border border-blue-200 dark:border-blue-800">
                  <div className="font-medium text-sm text-blue-700 dark:text-blue-300">Brand: {renderPreviewResult.brandAudit.name}</div>
                  
                  {/* Color Swatches */}
                  <div className="flex flex-wrap gap-2">
                    {renderPreviewResult.brandAudit.primaryColor && (
                      <div className="flex items-center gap-1.5 text-xs" title="Primary Color">
                        <div className="w-4 h-4 rounded border" style={{ backgroundColor: renderPreviewResult.brandAudit.primaryColor }}></div>
                        <span>{renderPreviewResult.brandAudit.primaryColor}</span>
                      </div>
                    )}
                    {renderPreviewResult.brandAudit.secondaryColor && (
                      <div className="flex items-center gap-1.5 text-xs" title="Secondary Color">
                        <div className="w-4 h-4 rounded border" style={{ backgroundColor: renderPreviewResult.brandAudit.secondaryColor }}></div>
                        <span>{renderPreviewResult.brandAudit.secondaryColor}</span>
                      </div>
                    )}
                    {renderPreviewResult.brandAudit.ctaColor && (
                      <div className="flex items-center gap-1.5 text-xs" title="CTA Color">
                        <div className="w-4 h-4 rounded border" style={{ backgroundColor: renderPreviewResult.brandAudit.ctaColor }}></div>
                        <span>{renderPreviewResult.brandAudit.ctaColor}</span>
                      </div>
                    )}
                  </div>
                  
                  {/* Logo Preview */}
                  {renderPreviewResult.brandAudit.logoUrl && (
                    <div className="flex items-center gap-2">
                      <img 
                        src={renderPreviewResult.brandAudit.logoUrl} 
                        alt="Brand Logo" 
                        className="h-6 w-auto object-contain rounded"
                        onError={(e) => (e.currentTarget.style.display = 'none')}
                      />
                      <span className="text-xs text-muted-foreground">Logo</span>
                    </div>
                  )}
                  
                  {/* Hero Image Preview */}
                  {renderPreviewResult.brandAudit.heroImageUrl && (
                    <div className="space-y-1">
                      <span className="text-xs text-muted-foreground">Hero Image:</span>
                      <img 
                        src={renderPreviewResult.brandAudit.heroImageUrl} 
                        alt="Hero Banner" 
                        className="w-full h-16 object-cover rounded border"
                        onError={(e) => (e.currentTarget.style.display = 'none')}
                      />
                    </div>
                  )}
                </div>
              )}
              
              {/* Validation Results */}
              {renderPreviewResult?.validation && (
                <div className="space-y-2 p-3 bg-muted rounded-lg">
                  <div className="flex items-center gap-2">
                    {renderPreviewResult.validation.passed ? (
                      <CheckCircle className="h-5 w-5 text-green-500" />
                    ) : (
                      <AlertCircle className="h-5 w-5 text-yellow-500" />
                    )}
                    <span className="font-medium text-sm">
                      {renderPreviewResult.validation.passed ? "All Checks Passed" : "Some Checks Need Attention"}
                    </span>
                  </div>
                  <div className="space-y-1 text-xs">
                    {Object.entries(renderPreviewResult.validation.checks).map(([key, passed]) => (
                      <div key={key} className="flex items-center gap-2">
                        {passed ? (
                          <CheckCircle className="h-3 w-3 text-green-500" />
                        ) : (
                          <AlertCircle className="h-3 w-3 text-red-500" />
                        )}
                        <span className={passed ? "text-muted-foreground" : "text-destructive"}>
                          {key.replace(/([A-Z])/g, ' $1').replace(/^./, str => str.toUpperCase())}
                        </span>
                      </div>
                    ))}
                  </div>
                  
                  {/* Empty Translation Warning */}
                  {renderPreviewResult.validation.emptyTranslationKeys && renderPreviewResult.validation.emptyTranslationKeys.length > 0 && (
                    <div className="mt-2 p-2 bg-yellow-50 dark:bg-yellow-950/30 rounded border border-yellow-200 dark:border-yellow-800">
                      <div className="flex items-start gap-2">
                        <AlertCircle className="h-4 w-4 text-yellow-600 mt-0.5 shrink-0" />
                        <div>
                          <p className="text-xs font-medium text-yellow-700 dark:text-yellow-400">Empty Translations Detected</p>
                          <p className="text-xs text-yellow-600 dark:text-yellow-500 mt-0.5">
                            The following keys are empty in "{renderPreviewLanguage}": {renderPreviewResult.validation.emptyTranslationKeys.slice(0, 5).join(", ")}
                            {renderPreviewResult.validation.emptyTranslationKeys.length > 5 && ` +${renderPreviewResult.validation.emptyTranslationKeys.length - 5} more`}
                          </p>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
            
            {/* Rendered Preview */}
            <div className="md:col-span-2 border rounded-lg overflow-hidden bg-white" style={{ height: "65vh" }}>
              {renderPreviewResult?.rendered?.html ? (
                <iframe
                  srcDoc={renderPreviewResult.rendered.html}
                  className="w-full h-full"
                  title="Rendered Email Preview"
                  sandbox=""
                />
              ) : (
                <div className="flex flex-col items-center justify-center h-full text-muted-foreground gap-2">
                  <FileText className="h-12 w-12" />
                  <p className="text-sm">Click "Run Render Preview" to see rendered output</p>
                </div>
              )}
            </div>
          </div>
          
          {/* Subject Line Preview */}
          {renderPreviewResult?.rendered?.subject && (
            <div className="p-3 bg-muted rounded-lg">
              <Label className="text-xs text-muted-foreground">Rendered Subject</Label>
              <p className="font-medium text-sm mt-1">{renderPreviewResult.rendered.subject}</p>
            </div>
          )}
          
          <DialogFooter>
            <Button variant="outline" onClick={() => {
              setRenderPreviewOpen(false);
              setRenderPreviewTemplate(null);
              setRenderPreviewResult(null);
            }}>
              Close
            </Button>
            {renderPreviewResult?.validation?.passed && (
              <Button onClick={() => {
                if (renderPreviewTemplate) {
                  openSendTestDialog(renderPreviewTemplate);
                  setRenderPreviewOpen(false);
                }
              }}>
                <Send className="h-4 w-4 mr-2" />
                Send Test Email
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import ZIP Dialog */}
      <Dialog open={importDialogOpen} onOpenChange={setImportDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Import Enterprise ZIP</DialogTitle>
            <DialogDescription>
              Upload a ZIP package containing master_blueprint.html and translations.json to rehydrate a template.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="border-2 border-dashed rounded-lg p-8 text-center">
              <Upload className="h-10 w-10 mx-auto text-muted-foreground mb-4" />
              <p className="text-sm text-muted-foreground mb-4">
                Select a ZIP file exported from MailForge
              </p>
              <label>
                <input
                  type="file"
                  accept=".zip"
                  onChange={handleImportZip}
                  className="hidden"
                  data-testid="input-import-zip"
                />
                <Button variant="outline" asChild disabled={isImporting} data-testid="button-choose-zip">
                  <span>{isImporting ? "Importing..." : "Choose ZIP File"}</span>
                </Button>
              </label>
            </div>
            <div className="text-xs text-muted-foreground">
              <p className="font-medium mb-1">Expected ZIP contents:</p>
              <ul className="list-disc list-inside space-y-0.5">
                <li>master_blueprint.html - Email template HTML</li>
                <li>translations.json - Brand and translation data</li>
              </ul>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setImportDialogOpen(false)} data-testid="button-cancel-import">
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Success Modal */}
      <Dialog open={!!importSuccessData} onOpenChange={(open) => !open && setImportSuccessData(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span className="text-green-500">✓</span>
              Import Complete
            </DialogTitle>
            <DialogDescription>
              Enterprise template rehydrated successfully
            </DialogDescription>
          </DialogHeader>
          {importSuccessData && (
            <div className="space-y-4">
              <div className="p-3 bg-muted rounded-lg">
                <p className="text-sm font-medium">Blueprint Name</p>
                <p className="text-lg">{importSuccessData.templateName}</p>
              </div>
              
              <div className="p-3 bg-muted rounded-lg">
                <p className="text-sm font-medium mb-2">
                  Languages Imported: {importSuccessData.languageCount}
                </p>
                <div className="flex flex-wrap gap-1">
                  {importSuccessData.languages.map(lang => (
                    <span key={lang} className="px-2 py-0.5 bg-primary/10 text-primary text-xs rounded">
                      {lang}
                    </span>
                  ))}
                </div>
              </div>
              
              <div className="p-3 bg-muted rounded-lg">
                <p className="text-sm font-medium">Brand Mapping</p>
                <p className="text-sm">
                  Detected Brand: <span className="font-semibold">{importSuccessData.brandName}</span>
                  {importSuccessData.brandName !== "Not specified" && (
                    <span className="text-muted-foreground ml-1">(Logo & Colors synced)</span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  {importSuccessData.translationTagCount} translation placeholder(s) detected
                </p>
              </div>
              
              <div className="p-3 bg-muted rounded-lg">
                <p className="text-sm font-medium mb-2">Brand Tags Checklist</p>
                <div className="space-y-1 text-sm">
                  {importSuccessData.brandTagsFound.map(tag => (
                    <div key={tag} className="flex items-center gap-2 text-green-600 dark:text-green-400">
                      <span>✓</span>
                      <code className="text-xs">{tag}</code>
                    </div>
                  ))}
                  {importSuccessData.brandTagsMissing.length > 0 && (
                    <div className="mt-2 pt-2 border-t">
                      <p className="text-xs text-muted-foreground mb-1">Not found (optional):</p>
                      {importSuccessData.brandTagsMissing.map(tag => (
                        <div key={tag} className="flex items-center gap-2 text-muted-foreground">
                          <span>○</span>
                          <code className="text-xs">{tag}</code>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              
              <div className="p-3 bg-green-500/10 border border-green-500/20 rounded-lg text-center">
                <p className="text-sm text-green-600 dark:text-green-400 font-medium">
                  System Ready - Template imported successfully
                </p>
              </div>
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setImportSuccessData(null)} data-testid="button-close-import-success">
              Close
            </Button>
            <Button 
              onClick={() => {
                const imported = templates?.find(t => t.name.includes(importSuccessData?.templateName || "") && t.name.includes("(Imported)"));
                if (imported) {
                  openEditDialog(imported);
                }
                setImportSuccessData(null);
              }}
              data-testid="button-open-in-editor"
            >
              <Edit className="h-4 w-4 mr-2" />
              Open in Editor
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* Delete Confirmation Dialog */}
      <Dialog open={deleteConfirmOpen} onOpenChange={(open) => {
        if (!open) {
          setDeleteConfirmOpen(false);
          setTemplateToDelete(null);
        }
      }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertCircle className="h-5 w-5 text-destructive" />
              Delete Template
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete this template? This action cannot be undone.
            </DialogDescription>
          </DialogHeader>
          {templateToDelete && (
            <div className="p-3 bg-muted rounded-lg">
              <p className="font-medium text-sm">{templateToDelete.name}</p>
              <p className="text-xs text-muted-foreground mt-1 truncate">{templateToDelete.subject}</p>
              {templateToDelete.brand && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-500/10 text-blue-600 dark:text-blue-400 text-xs rounded-full mt-2">
                  <FileText className="h-3 w-3" />
                  {templateToDelete.brand}
                </span>
              )}
            </div>
          )}
          <DialogFooter className="gap-2">
            <Button 
              variant="outline" 
              onClick={() => {
                setDeleteConfirmOpen(false);
                setTemplateToDelete(null);
              }}
              data-testid="button-cancel-delete"
            >
              Cancel
            </Button>
            <Button 
              variant="destructive"
              onClick={confirmDelete}
              disabled={deleteMutation.isPending}
              data-testid="button-confirm-delete"
            >
              {deleteMutation.isPending ? "Deleting..." : "Delete Template"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
