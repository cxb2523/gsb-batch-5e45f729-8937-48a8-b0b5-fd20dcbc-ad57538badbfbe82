// Error strings also travel through storage and extension messages. Legacy
// one-line messages can be rendered here without a migration.
export function renderError(container, message) {
  container.hidden = !message;
  container.replaceChildren();
  if (!message) return;
  const [summary, ...lines] = message.split("\n");
  container.append(document.createTextNode(summary));
  if (!lines.length) return;
  const details = document.createElement("details");
  details.className = "error-details";
  const label = document.createElement("summary");
  label.textContent = "错误详情";
  const text = document.createElement("pre");
  text.tabIndex = 0;
  text.textContent = lines.join("\n");
  details.append(label, text);
  container.append(details);
}
