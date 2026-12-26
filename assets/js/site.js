/**
 * ChillPill Gaming Cafe — public website logic.
 * Cafe info (name, tagline, hours, address, WhatsApp number) and announcements/notices
 * are pulled live from Supabase. Falls back to default config if offline.
 */
(function () {
  "use strict";

  const CFG = window.APP_CONFIG || {};
  const live = {
    CAFE_NAME: CFG.CAFE_NAME || "ChillPill Gaming Cafe",
    CAFE_TAGLINE: CFG.CAFE_TAGLINE || "Console gaming, snacks & good vibes.",
    CAFE_LOCATION: CFG.CAFE_LOCATION || "Budhanilkantha, Kathmandu",
    CAFE_ADDRESS_LINE: CFG.CAFE_ADDRESS_LINE || "Budhanilkantha, Kathmandu, Nepal",
    OPENING_HOURS: CFG.OPENING_HOURS || "7:00 AM – 8:00 PM · Every day",
    WHATSAPP_NUMBER: CFG.WHATSAPP_NUMBER || "9779765130636",
    WHATSAPP_DEFAULT_MESSAGE: CFG.WHATSAPP_DEFAULT_MESSAGE || "Hi! I'd like to book a PlayStation slot at ChillPill Gaming Cafe."
  };

  const inr = (value) =>
    "रु " + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 }).format(value || 0);

  // Default menu items if Supabase table is empty or offline
  const DEFAULT_MENU = (typeof window !== "undefined" && Array.isArray(window.REVISED_MENU_ITEMS) && window.REVISED_MENU_ITEMS.length > 0)
    ? window.REVISED_MENU_ITEMS
    : [
    // Coffee
    { name: "Ice Americano", price: 170, category: "Specialty Coffee (Hot & Cold)" },
    { name: "Americano (Hot/Cold)", price: 150, category: "Specialty Coffee (Hot & Cold)" },
    { name: "Cappuccino (Hot/Cold)", price: 180, category: "Specialty Coffee (Hot & Cold)" },
    { name: "Espresso (Single/Double)", price: 120, category: "Specialty Coffee (Hot & Cold)" },
    // Cold Drinks & Beverages
    { name: "Fresh Mint Mojito", price: 150, category: "Chilled Drinks & Refreshers" },
    { name: "Sweet Lassi", price: 120, category: "Chilled Drinks & Refreshers" },
    { name: "Banana Lassi", price: 140, category: "Chilled Drinks & Refreshers" },
    { name: "Coke", price: 60, category: "Chilled Drinks & Refreshers" },
    { name: "Sprite", price: 60, category: "Chilled Drinks & Refreshers" },
    { name: "Fanta", price: 60, category: "Chilled Drinks & Refreshers" },
    { name: "Chilled Beer", price: 350, category: "Chilled Drinks & Refreshers" },
    // Bakery & Pastries
    { name: "Butter Croissant", price: 120, category: "Bakery & Desserts" },
    { name: "Fresh Muffins", price: 80, category: "Bakery & Desserts" },
    { name: "Glazed Donuts", price: 90, category: "Bakery & Desserts" },
    { name: "Chocochip Cookies", price: 60, category: "Bakery & Desserts" },
    { name: "Chocolate Brownies", price: 120, category: "Bakery & Desserts" },
    { name: "Assorted Pastries", price: 130, category: "Bakery & Desserts" },
    // Food & Hot Snacks
    { name: "Sekuwa (Chicken/Buff)", price: 250, category: "Hot Snacks & Bites" },
    { name: "Grilled Club Sandwich", price: 180, category: "Hot Snacks & Bites" },
    { name: "Fresh Patties (Veg/Chicken)", price: 70, category: "Hot Snacks & Bites" }
  ];

  function whatsappUrl(message) {
    const number = (live.WHATSAPP_NUMBER || "").replace(/[^\d]/g, "");
    const text = encodeURIComponent(message || live.WHATSAPP_DEFAULT_MESSAGE || "Hi! I'd like to book a PlayStation slot.");
    if (!number || !live.WHATSAPP_NUMBER || live.WHATSAPP_NUMBER.startsWith("PLACEHOLDER")) return null;
    return `https://wa.me/${number}?text=${text}`;
  }

  function wireWhatsappLinks() {
    const url = whatsappUrl();
    const ids = ["nav-whatsapp", "nav-whatsapp-mobile", "hero-whatsapp", "pricing-whatsapp", "contact-whatsapp", "fab-whatsapp", "trn-empty-whatsapp"];
    ids.forEach((id) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (url) {
        el.href = url;
        el.setAttribute("target", "_blank");
        el.removeAttribute("title");
      } else {
        el.removeAttribute("target");
        el.href = "#contact";
        el.title = "WhatsApp number not set up yet — see the Contact section.";
      }
    });
  }

  function fillCafeInfo() {
    document.title = `${live.CAFE_NAME || "ChillPill Gaming Cafe"} — ${live.CAFE_LOCATION || ""}`;
    const set = (id, value) => { const el = document.getElementById(id); if (el && value) el.textContent = value; };
    set("hero-tagline", live.CAFE_TAGLINE);
    set("hero-location", "📍 " + (live.CAFE_LOCATION || ""));
    set("hero-hours", live.OPENING_HOURS);
    set("contact-address", live.CAFE_ADDRESS_LINE);
    set("contact-hours", live.OPENING_HOURS);
    set("footer-cafe-name", live.CAFE_NAME);
    const yr = document.getElementById("footer-year");
    if (yr) yr.textContent = new Date().getFullYear();
  }

  function wireMobileMenu() {
    const button = document.getElementById("mobile-menu-button");
    const menu = document.getElementById("mobile-menu");
    if (!button || !menu) return;
    button.addEventListener("click", () => {
      const isHidden = menu.classList.toggle("hidden");
      button.setAttribute("aria-expanded", String(!isHidden));
    });
    menu.querySelectorAll("a").forEach((link) => link.addEventListener("click", () => menu.classList.add("hidden")));
  }

  // ---------- NOTICE POPUP SYSTEM ----------
  let currentActiveNoticeId = null;

  function openNoticeModal() {
    const modal = document.getElementById("notice-modal");
    if (!modal) return;
    modal.classList.remove("hidden");
    modal.classList.add("flex");
    document.body.style.overflow = "hidden";
  }

  function closeNoticeModal() {
    const modal = document.getElementById("notice-modal");
    if (!modal) return;
    modal.classList.add("hidden");
    modal.classList.remove("flex");
    document.body.style.overflow = "";
    try {
      sessionStorage.setItem("cp_notice_dismissed", "1");
      if (currentActiveNoticeId) {
        sessionStorage.setItem("cp_notice_dismissed_" + currentActiveNoticeId, "1");
      }
    } catch (e) {}
  }

  function wireNoticeModal() {
    const closeX = document.getElementById("notice-close-x");
    const dismissBtn = document.getElementById("notice-dismiss-btn");
    const modal = document.getElementById("notice-modal");
    const banner = document.getElementById("top-announcement-banner");

    if (closeX) closeX.addEventListener("click", closeNoticeModal);
    if (dismissBtn) dismissBtn.addEventListener("click", closeNoticeModal);
    if (modal) {
      modal.addEventListener("click", (e) => {
        if (e.target === modal) closeNoticeModal();
      });
    }
    if (banner) {
      banner.addEventListener("click", openNoticeModal);
    }
  }

  async function loadNotices() {
    const banner = document.getElementById("top-announcement-banner");
    const modal = document.getElementById("notice-modal");

    // Ensure hidden by default
    if (banner) {
      banner.classList.add("hidden");
      banner.classList.remove("flex");
    }
    if (modal) {
      modal.classList.add("hidden");
      modal.classList.remove("flex");
    }

    let notice = null;

    if (window.SUPABASE_CONFIGURED && window.sb) {
      try {
        const { data, error } = await window.sb
          .from("notices")
          .select("*")
          .eq("active", true)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (!error && data) {
          notice = data;
        }
      } catch (err) {
        console.warn("[ChillPill] Notice fetch failed:", err);
      }
    }

    // If no active notice exists, keep everything hidden and exit!
    if (!notice || !notice.active) {
      return;
    }

    currentActiveNoticeId = notice.id;

    // Show and configure the top announcement banner
    if (banner) {
      const bannerBadge = document.getElementById("banner-badge");
      const bannerText = document.getElementById("banner-text");

      if (bannerBadge && notice.badge) bannerBadge.textContent = notice.badge;
      if (bannerText && notice.title) {
        bannerText.innerHTML = `<strong>${notice.title}</strong>`;
      }
      banner.classList.remove("hidden");
      banner.classList.add("flex");
    }

    // Configure the modal elements
    const titleEl = document.getElementById("notice-modal-title");
    const badgeEl = document.getElementById("notice-badge");
    const bodyEl = document.getElementById("notice-body-text");
    const imgWrap = document.getElementById("notice-image-wrap");
    const imgEl = document.getElementById("notice-image");
    const actionBtn = document.getElementById("notice-action-btn");
    const actionBtnText = document.getElementById("notice-action-btn-text");

    if (titleEl && notice.title) titleEl.textContent = notice.title;
    if (badgeEl && notice.badge) badgeEl.textContent = notice.badge;
    if (bodyEl && notice.message) bodyEl.textContent = notice.message;

    if (notice.image_url && imgWrap && imgEl) {
      imgEl.src = notice.image_url;
      imgWrap.classList.remove("hidden");
    } else if (imgWrap) {
      imgWrap.classList.add("hidden");
    }

    if (actionBtn) {
      if (notice.button_url || notice.button_text) {
        actionBtn.classList.remove("hidden");
        if (actionBtnText && notice.button_text) actionBtnText.textContent = notice.button_text;
        actionBtn.href = notice.button_url || whatsappUrl() || "#contact";
      } else {
        const waUrl = whatsappUrl();
        if (waUrl) {
          actionBtn.classList.remove("hidden");
          if (actionBtnText) actionBtnText.textContent = "Inquire on WhatsApp";
          actionBtn.href = waUrl;
        } else {
          actionBtn.classList.add("hidden");
        }
      }
    }

    if (window.lucide) {
      lucide.createIcons();
    }

    // Only auto popup if the notice has popup enabled and hasn't been dismissed in this session
    if (notice.popup) {
      let dismissed = false;
      try {
        dismissed = sessionStorage.getItem("cp_notice_dismissed_" + notice.id) === "1" ||
                    sessionStorage.getItem("cp_notice_dismissed") === "1";
      } catch (e) {}

      if (!dismissed) {
        setTimeout(() => {
          openNoticeModal();
        }, 600);
      }
    }
  }

  // ---------- MENU SYSTEM ----------
  function renderCategorizedMenu(items) {
    const grid = document.getElementById("menu-grid");
    const fallback = document.getElementById("menu-fallback");
    if (!grid) return;

    if (!items || !items.length) {
      if (fallback) fallback.classList.remove("hidden");
      return;
    }
    if (fallback) fallback.classList.add("hidden");

    // Group items by category
    const categories = {};
    items.forEach((item) => {
      const cat = item.category || "Food & Drinks";
      if (!categories[cat]) categories[cat] = [];
      categories[cat].push(item);
    });

    let html = "";
    Object.keys(categories).forEach((catName) => {
      const catItems = categories[catName];
      html += `
        <div class="menu-category-group">
          <div class="flex items-center gap-3 mb-3">
            <h3 class="text-lg font-bold">${catName}</h3>
            <div class="h-px flex-1 bg-slate-700/60"></div>
            <span class="mono text-xs text-[#d8ff45] font-semibold">${catItems.length} items</span>
          </div>
          <div class="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            ${catItems
              .map(
                (item) => `
              <div class="panel rounded-xl p-4 flex items-center justify-between gap-3 hover:border-slate-500 transition">
                <span class="font-medium">${item.name}</span>
                <span class="mono text-[#d8ff45] font-bold shrink-0">${inr(item.price)}</span>
              </div>`
              )
              .join("")}
          </div>
        </div>
      `;
    });

    grid.innerHTML = html;
  }

  const PUBLIC_CACHE_KEY = "chillpill_public_cache_v1";
  const PUBLIC_CACHE_TTL_MS = 10 * 60 * 1000;

  function readPublicCache() {
    try {
      const raw = localStorage.getItem(PUBLIC_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (_) { return null; }
  }

  function writePublicCache(patch) {
    try {
      const current = readPublicCache() || {};
      localStorage.setItem(PUBLIC_CACHE_KEY, JSON.stringify({ ...current, ...patch, savedAt: Date.now() }));
    } catch (_) {}
  }

  function applySettings(data) {
    if (!data) return;
    if (data.cafe_name) live.CAFE_NAME = data.cafe_name;
    if (data.cafe_tagline) live.CAFE_TAGLINE = data.cafe_tagline;
    if (data.cafe_location) live.CAFE_LOCATION = data.cafe_location;
    if (data.cafe_address) live.CAFE_ADDRESS_LINE = data.cafe_address;
    if (data.opening_hours) live.OPENING_HOURS = data.opening_hours;
    if (data.whatsapp_number) live.WHATSAPP_NUMBER = data.whatsapp_number;
    if (data.whatsapp_message) live.WHATSAPP_DEFAULT_MESSAGE = data.whatsapp_message;
    fillCafeInfo();
    wireWhatsappLinks();
  }

  async function loadSettings() {
    const cached = readPublicCache();
    if (cached?.settings) applySettings(cached.settings);
    if (!window.SUPABASE_CONFIGURED) return;
    try {
      const { data, error } = await window.sb.from("settings").select("*").eq("id", 1).maybeSingle();
      if (error || !data) return;
      applySettings(data);
      writePublicCache({ settings: data });
    } catch (e) {
      console.warn("[ChillPill] Settings fetch error:", e);
    }
  }

  async function loadMenu() {
    const cached = readPublicCache();
    let items = [];
    if (Array.isArray(cached?.menu) && cached.menu.length) {
      items = cached.menu;
      renderCategorizedMenu(items);
    }

    // Skip network re-fetch if cached menu is still fresh (SWR TTL).
    if (cached?.menu && cached.savedAt && Date.now() - cached.savedAt < PUBLIC_CACHE_TTL_MS && items.length) {
      return;
    }

    if (window.SUPABASE_CONFIGURED) {
      try {
        const fetched = [];
        for (let offset = 0; ; offset += 1000) {
          const { data, error } = await window.sb
            .from("menu_items")
            .select("id,name,price,category,supplier")
            .order("category", { ascending: true })
            .order("name", { ascending: true })
            .range(offset, offset + 999);
          if (error) break;
          fetched.push(...(data || []));
          if (!data || data.length < 1000) break;
        }
        if (fetched.length) {
          // Exclude station add-ons (like "Extra Joystick") from food menu
          items = fetched.filter((item) => item.category !== "Add-ons");
          writePublicCache({ menu: items });
        }
      } catch (err) {
        console.warn("[ChillPill] Menu fetch error:", err);
      }
    }

    // Fall back to default menu items if DB is empty or offline
    if (!items.length) {
      items = DEFAULT_MENU;
    }

    renderCategorizedMenu(items);
  }

  // ── FAQ accordion ──────────────────────────────────────────────────────────
  function initFaqAccordion() {
    const accordion = document.getElementById("faq-accordion");
    if (!accordion) return;
    accordion.querySelectorAll(".faq-question").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = btn.closest(".faq-item");
        const isOpen = item.classList.contains("open");
        // Close all
        accordion.querySelectorAll(".faq-item.open").forEach((el) => {
          el.classList.remove("open");
          el.querySelector(".faq-question").setAttribute("aria-expanded", "false");
        });
        // Open clicked (unless it was already open)
        if (!isOpen) {
          item.classList.add("open");
          btn.setAttribute("aria-expanded", "true");
        }
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); btn.click(); }
      });
    });
  }

  // ── TOURNAMENTS (homepage spotlight) ───────────────────────────────────────
  async function loadTournament() {
    if (!window.SUPABASE_CONFIGURED || !window.sb) return;

    try {
      // Fetch the primary tournament to spotlight
      const { data: t } = await window.sb.from("tournaments")
        .select("*")
        .eq("show_on_homepage", true)
        .not("status", "eq", "cancelled")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!t) return;

      updateNavTournamentBadge(t);
      renderTournamentSpotlight(t);
      if (window.lucide) lucide.createIcons();
    } catch (err) {
      console.warn("[ChillPill] Tournament spotlight load error:", err);
    }
  }

  function updateNavTournamentBadge(t) {
    const badgeEl = document.getElementById("nav-trn-badge");
    const mobileBadge = document.getElementById("nav-trn-badge-mobile");
    if (!t) return;

    if (t.status === "registration_open") {
      if (badgeEl) {
        badgeEl.className = "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-green-500/20 text-green-300 border border-green-500/40 leading-none";
        badgeEl.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse inline-block"></span> Register';
      }
      if (mobileBadge) {
        mobileBadge.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-green-500/20 text-green-300 border border-green-500/40";
        mobileBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse inline-block"></span> Register Open';
      }
    } else if (t.status === "ongoing") {
      if (badgeEl) {
        badgeEl.className = "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40 leading-none";
        badgeEl.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse inline-block"></span> Live';
      }
      if (mobileBadge) {
        mobileBadge.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40";
        mobileBadge.innerHTML = '<span class="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse inline-block"></span> Live';
      }
    } else if (t.status === "completed") {
      if (badgeEl) {
        badgeEl.className = "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-[#d8ff45]/20 text-[#d8ff45] border border-[#d8ff45]/40 leading-none";
        badgeEl.innerHTML = '🏆 Results';
      }
      if (mobileBadge) {
        mobileBadge.className = "inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-[#d8ff45]/20 text-[#d8ff45] border border-[#d8ff45]/40";
        mobileBadge.innerHTML = 'Results';
      }
    }
  }

  function renderTournamentSpotlight(t) {
    const statusMap = {
      registration_open: { label: "Registration Open", cls: "bg-green-500/20 text-green-300 border border-green-500/40" },
      registration_closed: { label: "Registration Closed", cls: "bg-amber-500/20 text-amber-300 border border-amber-500/40" },
      ongoing: { label: "Live Ongoing", cls: "bg-sky-500/20 text-sky-300 border border-sky-500/40" },
      completed: { label: "Completed", cls: "bg-[#d8ff45]/20 text-[#d8ff45] border border-[#d8ff45]/40" },
      draft: { label: "Coming Soon", cls: "bg-slate-700 text-slate-300" }
    };
    const sInfo = statusMap[t.status] || { label: t.status, cls: "bg-slate-700 text-slate-300" };

    const gameEl = document.getElementById("spotlight-game");
    if (gameEl) gameEl.textContent = t.game || "Tournament";

    const statusEl = document.getElementById("spotlight-status");
    if (statusEl) {
      statusEl.textContent = sInfo.label;
      statusEl.className = `text-xs font-bold px-3 py-1 rounded-full ${sInfo.cls}`;
    }

    const titleEl = document.getElementById("spotlight-title");
    if (titleEl) titleEl.textContent = t.name;

    const descEl = document.getElementById("spotlight-desc");
    if (descEl && t.description) descEl.textContent = t.description;
  }


  document.addEventListener("DOMContentLoaded", () => {
    fillCafeInfo();
    wireWhatsappLinks();
    wireMobileMenu();
    wireNoticeModal();
    loadSettings();
    loadMenu();
    loadNotices();
    loadTournament();
    initFaqAccordion();
    if (window.lucide) lucide.createIcons();
  });
})();
