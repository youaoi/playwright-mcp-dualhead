'use strict';

function ensureTracker() {
  if (!globalThis.__playwrightMcpDualheadTracker) {
    globalThis.__playwrightMcpDualheadTracker = {
      pages: [],
      activePage: null,
      selectIndex(index) {
        if (index >= 0 && index < this.pages.length) {
          this.activePage = this.pages[index];
        }
      },
      getActivePage() {
        this.pages = this.pages.filter((p) => !p.isClosed());
        if (this.activePage && !this.activePage.isClosed()) {
          return this.activePage;
        }
        this.activePage = this.pages[this.pages.length - 1] || null;
        return this.activePage;
      },
    };
  }
  return globalThis.__playwrightMcpDualheadTracker;
}

async function initTabTracker({ page }) {
  const tracker = ensureTracker();
  if (!tracker.pages.includes(page)) {
    tracker.pages.push(page);
  }
  tracker.activePage = page;

  const markActive = () => {
    if (!page.isClosed()) {
      tracker.activePage = page;
    }
  };
  page.on('domcontentloaded', markActive);
  page.on('load', markActive);
  page.on('close', () => {
    tracker.pages = tracker.pages.filter((p) => p !== page && !p.isClosed());
    if (tracker.activePage === page) {
      tracker.activePage = tracker.pages[tracker.pages.length - 1] || null;
    }
  });
}

module.exports = {
  default: initTabTracker,
  ensureTracker,
};
