import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Plus, Save, Trash2, Info } from "lucide-react";
import type { Brand } from "@shared/schema";

interface TranslationEntry {
  key: string;
  en: string;
  pt_BR: string;
  es: string;
}

const DEFAULT_TRANSLATION_KEYS = [
  "subject_welcome",
  "cta_claim_bonus",
  "cta_play_now",
  "footer_unsubscribe",
  "footer_privacy",
  "greeting",
];

const DEFAULT_TRANSLATIONS: Record<string, Record<string, string>> = {
  en: {
    subject_welcome: "Welcome to {{brand_name}}!",
    cta_claim_bonus: "Claim Your Bonus",
    cta_play_now: "Play Now",
    footer_unsubscribe: "Unsubscribe",
    footer_privacy: "Privacy Policy",
    greeting: "Hello {{first_name}}!",
  },
  pt_BR: {
    subject_welcome: "Bem-vindo ao {{brand_name}}!",
    cta_claim_bonus: "Resgatar Seu Bônus",
    cta_play_now: "Jogar Agora",
    footer_unsubscribe: "Cancelar Inscrição",
    footer_privacy: "Política de Privacidade",
    greeting: "Olá {{first_name}}!",
  },
  es: {
    subject_welcome: "¡Bienvenido a {{brand_name}}!",
    cta_claim_bonus: "Reclama Tu Bono",
    cta_play_now: "Jugar Ahora",
    footer_unsubscribe: "Darse de Baja",
    footer_privacy: "Política de Privacidad",
    greeting: "¡Hola {{first_name}}!",
  },
};

export default function TranslationsPage() {
  const { toast } = useToast();
  const [selectedBrandId, setSelectedBrandId] = useState<number | null>(null);
  const [translations, setTranslations] = useState<TranslationEntry[]>([]);
  const [newKey, setNewKey] = useState("");

  const { data: brands, isLoading: brandsLoading } = useQuery<Brand[]>({
    queryKey: ["/api/brands"],
  });

  const selectedBrand = brands?.find(b => b.id === selectedBrandId);

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!selectedBrandId || !selectedBrand) return;
      
      const translationsObj: Record<string, Record<string, string>> = {
        en: {},
        pt_BR: {},
        es: {},
      };
      
      translations.forEach(entry => {
        if (entry.en) translationsObj.en[entry.key] = entry.en;
        if (entry.pt_BR) translationsObj.pt_BR[entry.key] = entry.pt_BR;
        if (entry.es) translationsObj.es[entry.key] = entry.es;
      });
      
      return apiRequest("PATCH", `/api/brands/${selectedBrandId}`, {
        name: selectedBrand.name,
        translations: translationsObj,
      });
    },
    onSuccess: () => {
      toast({ title: "Translations saved successfully" });
      queryClient.invalidateQueries({ queryKey: ["/api/brands"] });
    },
    onError: (error: Error) => {
      toast({ title: "Failed to save translations", description: error.message, variant: "destructive" });
    },
  });

  const loadBrandTranslations = (brand: Brand) => {
    const brandTranslations = brand.translations as Record<string, Record<string, string>> | null;
    
    const allKeys = new Set<string>(DEFAULT_TRANSLATION_KEYS);
    
    if (brandTranslations) {
      Object.values(brandTranslations).forEach(langObj => {
        Object.keys(langObj).forEach(key => allKeys.add(key));
      });
    }
    
    const entries: TranslationEntry[] = Array.from(allKeys).map(key => ({
      key,
      en: brandTranslations?.en?.[key] || DEFAULT_TRANSLATIONS.en[key] || "",
      pt_BR: brandTranslations?.pt_BR?.[key] || DEFAULT_TRANSLATIONS.pt_BR[key] || "",
      es: brandTranslations?.es?.[key] || DEFAULT_TRANSLATIONS.es[key] || "",
    }));
    
    setTranslations(entries);
  };

  const handleBrandChange = (brandId: string) => {
    const id = parseInt(brandId, 10);
    setSelectedBrandId(id);
    const brand = brands?.find(b => b.id === id);
    if (brand) {
      loadBrandTranslations(brand);
    }
  };

  const updateTranslation = (key: string, lang: "en" | "pt_BR" | "es", value: string) => {
    setTranslations(prev => 
      prev.map(entry => 
        entry.key === key ? { ...entry, [lang]: value } : entry
      )
    );
  };

  const addNewKey = () => {
    if (!newKey.trim()) return;
    if (translations.some(t => t.key === newKey.trim())) {
      toast({ title: "Key already exists", variant: "destructive" });
      return;
    }
    
    setTranslations(prev => [
      ...prev,
      { key: newKey.trim(), en: "", pt_BR: "", es: "" },
    ]);
    setNewKey("");
  };

  const removeKey = (key: string) => {
    setTranslations(prev => prev.filter(t => t.key !== key));
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Global Translations"
        description="Manage translation keys for multi-language email campaigns"
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Info className="h-4 w-4" />
            How Translation Keys Work
          </CardTitle>
          <CardDescription>
            Use <code className="bg-muted px-1 rounded">{"{{ t.key_name }}"}</code> in your email templates. 
            The system will automatically replace it with the correct translation based on the contact's language.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap gap-2">
            {DEFAULT_TRANSLATION_KEYS.map(key => (
              <Badge key={key} variant="outline">
                {"{{ t." + key + " }}"}
              </Badge>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Select Brand</CardTitle>
          <CardDescription>
            Choose a brand to edit its translations
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Select 
            value={selectedBrandId?.toString() || ""} 
            onValueChange={handleBrandChange}
          >
            <SelectTrigger className="w-64" data-testid="select-brand-translations">
              <SelectValue placeholder="Select a brand" />
            </SelectTrigger>
            <SelectContent>
              {brands?.map(brand => (
                <SelectItem key={brand.id} value={brand.id.toString()}>
                  {brand.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardContent>
      </Card>

      {selectedBrand && (
        <>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle>Translations for {selectedBrand.name}</CardTitle>
                <CardDescription>
                  Edit translations side-by-side for English, Portuguese (BR), and Spanish
                </CardDescription>
              </div>
              <Button 
                onClick={() => saveMutation.mutate()} 
                disabled={saveMutation.isPending}
                data-testid="button-save-translations"
              >
                <Save className="h-4 w-4 mr-2" />
                {saveMutation.isPending ? "Saving..." : "Save Translations"}
              </Button>
            </CardHeader>
            <CardContent>
              <div className="flex gap-2 mb-4">
                <Input
                  placeholder="New translation key (e.g., cta_register)"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && addNewKey()}
                  data-testid="input-new-translation-key"
                />
                <Button onClick={addNewKey} variant="outline" data-testid="button-add-translation-key">
                  <Plus className="h-4 w-4 mr-2" />
                  Add Key
                </Button>
              </div>

              <div className="border rounded-lg overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-48">Key</TableHead>
                      <TableHead>English (en)</TableHead>
                      <TableHead>Portuguese (pt_BR)</TableHead>
                      <TableHead>Spanish (es)</TableHead>
                      <TableHead className="w-16"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {translations.map((entry) => (
                      <TableRow key={entry.key}>
                        <TableCell className="font-mono text-sm">
                          <Badge variant="secondary">{entry.key}</Badge>
                        </TableCell>
                        <TableCell>
                          <Textarea
                            value={entry.en}
                            onChange={(e) => updateTranslation(entry.key, "en", e.target.value)}
                            className="min-h-[60px] resize-none"
                            placeholder="English translation..."
                            data-testid={`input-translation-en-${entry.key}`}
                          />
                        </TableCell>
                        <TableCell>
                          <Textarea
                            value={entry.pt_BR}
                            onChange={(e) => updateTranslation(entry.key, "pt_BR", e.target.value)}
                            className="min-h-[60px] resize-none"
                            placeholder="Portuguese translation..."
                            data-testid={`input-translation-pt_BR-${entry.key}`}
                          />
                        </TableCell>
                        <TableCell>
                          <Textarea
                            value={entry.es}
                            onChange={(e) => updateTranslation(entry.key, "es", e.target.value)}
                            className="min-h-[60px] resize-none"
                            placeholder="Spanish translation..."
                            data-testid={`input-translation-es-${entry.key}`}
                          />
                        </TableCell>
                        <TableCell>
                          {!DEFAULT_TRANSLATION_KEYS.includes(entry.key) && (
                            <Button 
                              variant="ghost" 
                              size="icon"
                              onClick={() => removeKey(entry.key)}
                              data-testid={`button-remove-translation-${entry.key}`}
                            >
                              <Trash2 className="h-4 w-4 text-destructive" />
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {translations.length === 0 && (
                <div className="text-center py-8 text-muted-foreground">
                  No translations configured. Add a key to get started.
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Preview Template Usage</CardTitle>
              <CardDescription>
                Example of how to use translations in your email templates
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="bg-muted p-4 rounded-lg text-sm overflow-x-auto">
{`<html>
<body>
  <h1>{{ t.greeting }}</h1>
  <p>{{ t.subject_welcome }}</p>
  
  <a href="{{brand.hero_image}}" class="btn" style="background: {{brand.cta_color}}">
    {{ t.cta_claim_bonus }}
  </a>
  
  <footer>
    <a href="{{unsubscribe_link}}">{{ t.footer_unsubscribe }}</a>
    <a href="#">{{ t.footer_privacy }}</a>
  </footer>
</body>
</html>`}
              </pre>
            </CardContent>
          </Card>
        </>
      )}

      {brandsLoading && (
        <div className="text-center py-8 text-muted-foreground">
          Loading brands...
        </div>
      )}

      {!brandsLoading && brands?.length === 0 && (
        <Card>
          <CardContent className="py-8 text-center text-muted-foreground">
            No brands found. Create a brand first to manage translations.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
