const { Pool } = require("pg");
const pool = new Pool({ connectionString: process.env.DATABASE_URL || "postgresql://mailforge:mailforge_secure_2024@localhost:5432/mailforge" });

async function test() {
  const { rows: templates } = await pool.query("SELECT id, name, html, translations, subject FROM templates ORDER BY id");
  const { rows: brands } = await pool.query("SELECT id, name, logo_url, hero_image_url, primary_color, secondary_color, cta_color, footer_logo_url, website_url, translations, default_language, status FROM brands ORDER BY id");
  const activeBrands = brands.filter(b => b.status === 'active');

  const langs = ["en", "de", "fr", "pt_BR", "es", "uk", null];
  let total = 0, fails = [];

  for (const t of templates) {
    for (const b of activeBrands) {
      for (const lang of langs) {
        total++;
        let html = t.html || "";
        let subj = t.subject || "Test";
        const cl = lang || b.default_language || "en";

        // Merge translations (brand + template)
        let eff = {};
        if (b.translations) {
          try { eff = typeof b.translations === "string" ? JSON.parse(b.translations) : b.translations; } catch(e){}
        }
        if (t.translations) {
          try {
            const tt = typeof t.translations === "string" ? JSON.parse(t.translations) : t.translations;
            eff = {...eff, ...tt};
          } catch(e){}
        }

        // Render translations
        const lt = eff[cl] || eff["en"] || {};
        html = html.replace(/\{\{\s*t\.(\w+)\s*\}\}/g, (m,k) => k in lt ? lt[k] : m);
        subj = subj.replace(/\{\{\s*t\.(\w+)\s*\}\}/g, (m,k) => k in lt ? lt[k] : m);

        // Brand assets (both spaced and non-spaced)
        const brandVars = {
          "brand.logo_url": b.logo_url||"", "brand.hero_image": b.hero_image_url||"",
          "brand.primary_color": b.primary_color||"#4F46E5", "brand.secondary_color": b.secondary_color||"#7C3AED",
          "brand.cta_color": b.cta_color||"#10B981", "brand.button_color": b.cta_color||"#10B981",
          "brand.footer_logo": b.footer_logo_url||b.logo_url||"", "brand.brand_name": b.name||"",
          "brand.cta_url": b.website_url||"", "brand.unsubscribe_url": "https://admin.play-777-now.com/unsubscribe/1/"+b.id,
          "brand_name": b.name||""
        };
        for (const [k,v] of Object.entries(brandVars)) {
          const escaped = k.replace(/\./g, "\\.");
          html = html.replace(new RegExp("\\{\\{\\s*"+escaped+"\\s*\\}\\}", "g"), v);
          subj = subj.replace(new RegExp("\\{\\{\\s*"+escaped+"\\s*\\}\\}", "g"), v);
        }

        // HTML component blocks
        html = html.replace(/\{\{\s*hero_image\s*\}\}/g, b.hero_image_url ? '<img src="'+b.hero_image_url+'" style="width:100%">' : "");
        html = html.replace(/\{\{\s*footer_logo\s*\}\}/g, b.footer_logo_url ? '<img src="'+b.footer_logo_url+'" style="max-height:40px">' : "");
        html = html.replace(/\{\{\s*promo_code_block\s*\}\}/g, "");
        html = html.replace(/\{\{\s*promo_code_2_block\s*\}\}/g, "");
        html = html.replace(/\{\{\s*cta_button\s*\}\}/g, "");

        // Contact variables
        const contactVars = {
          "email": "test@example.com", "first_name": "John", "last_name": "Doe",
          "full_name": "John Doe",
          "unsubscribe_link": "https://admin.play-777-now.com/unsubscribe/1/"+b.id,
          "preferences_link": "https://admin.play-777-now.com/preferences/1/"+b.id,
          "user_language": cl
        };
        for (const [k,v] of Object.entries(contactVars)) {
          html = html.replace(new RegExp("\\{\\{\\s*"+k+"\\s*\\}\\}", "g"), v);
          subj = subj.replace(new RegExp("\\{\\{\\s*"+k+"\\s*\\}\\}", "g"), v);
        }

        // Legacy vars
        const legacyVars = {
          "logo_url": b.logo_url||"", "primary_color": b.primary_color||"#4F46E5",
          "secondary_color": b.secondary_color||"#7C3AED", "cta_color": b.cta_color||"#10B981",
          "hero_image_url": b.hero_image_url||""
        };
        for (const [k,v] of Object.entries(legacyVars)) {
          html = html.replace(new RegExp("\\{\\{\\s*"+k+"\\s*\\}\\}", "g"), v);
        }

        // CHECK: Any remaining {{ }} placeholders?
        const hm = html.match(/\{\{[^}]+\}\}/g) || [];
        const sm = subj.match(/\{\{[^}]+\}\}/g) || [];
        const all = [...new Set([...hm,...sm])];
        if (all.length > 0) {
          fails.push('FAIL: T"'+t.name+'"('+t.id+') + B"'+b.name+'"('+b.id+') + L"'+cl+'" => '+all.join(", "));
        }
      }
    }
  }

  console.log("\n========================================");
  console.log("DEEP RENDER TEST RESULTS");
  console.log("Templates: " + templates.length + " | Brands: " + activeBrands.length + " | Languages: " + langs.length);
  console.log("========================================");
  console.log("Total render tests: " + total);
  console.log("Passed: " + (total - fails.length));
  console.log("Failed: " + fails.length);
  if (fails.length > 0) {
    console.log("\n--- FAILURES ---");
    fails.forEach(f => console.log(f));
  } else {
    console.log("\nALL TESTS PASSED - Zero broken {{ }} placeholders in any combination!");
  }
  console.log("========================================\n");
  await pool.end();
}
test().catch(e => { console.error(e); process.exit(1); });
