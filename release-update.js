const latestRelease = "https://api.github.com/repos/Aurxs/BilibiliLiveDelay/releases/latest";
const checkInterval = 6 * 60 * 60 * 1000;
const retryInterval = 10 * 60 * 1000;

export async function checkForUpdate(link) {
  const installed = chrome.runtime.getManifest().version.split(".").map(Number);
  const { releaseCheck = {} } = await chrome.storage.local.get("releaseCheck");
  let version = releaseCheck.version;

  function render() {
    const parts = version?.split(".").map(Number) || [];
    let difference = 0;
    for (let i = 0; i < parts.length || i < installed.length; i++) {
      difference = (parts[i] || 0) - (installed[i] || 0);
      if (difference) break;
    }
    link.hidden = difference <= 0;
    if (!link.hidden) link.title = `更新到 v${version}（在 GitHub 查看）`;
  }

  render();
  if (Date.now() < releaseCheck.nextCheck) return;
  let interval = retryInterval;
  try {
    const response = await fetch(latestRelease, {
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const release = await response.json();
      const match = /^v?(\d+(?:\.\d+){1,3})$/.exec(release.tag_name);
      version = !release.draft && !release.prerelease && match ? match[1] : null;
      interval = checkInterval;
    } else if (response.status === 404) {
      version = null;
      interval = checkInterval;
    }
  } catch {
    // Keep the last known release when GitHub is unreachable.
  }
  render();
  await chrome.storage.local.set({ releaseCheck: { version: version ?? null, nextCheck: Date.now() + interval } });
}
