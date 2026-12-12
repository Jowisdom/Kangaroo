const preview = document.querySelector('#preview');
const gallery = document.querySelector('#gallery');
function activate(button) {
  for (const item of button.parentElement.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item === button));
  }
}
for (const button of document.querySelectorAll('[data-img]')) {
  button.addEventListener('click', () => {
    activate(button);
    preview.src = new URL(button.dataset.img + '.png', preview.src).href;
  });
}
for (const button of document.querySelectorAll('[data-detail]')) {
  button.addEventListener('click', () => {
    activate(button);
    document.querySelector('#detail').textContent = button.dataset.detail;
  });
}
const languageLinks = document.querySelectorAll('[data-language-switch]');
function updateLanguageLinks() {
  for (const link of languageLinks) link.hash = window.location.hash;
}
updateLanguageLinks();
window.addEventListener('hashchange', updateLanguageLinks);

const demoSteps = [...document.querySelectorAll('.demo-steps button')];
for (const button of demoSteps) {
  button.addEventListener('click', () => {
    activate(button);
    for (const step of demoSteps) {
      const frame = document.getElementById(step.getAttribute('aria-controls'));
      frame.hidden = step !== button;
    }
  });
}
function openScreenshot(source, description) {
  const image = gallery.querySelector('img');
  image.src = source;
  image.alt = description;
  gallery.showModal();
}

document.querySelector('#zoomBtn').addEventListener('click', () => {
  openScreenshot(preview.src, preview.alt);
});
for (const link of document.querySelectorAll('.feature-shot')) {
  link.addEventListener('click', event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openScreenshot(link.href, link.querySelector('img').alt);
  });
}
gallery.querySelector('button').addEventListener('click', () => gallery.close());
gallery.addEventListener('click', event => {
  if (event.target === gallery) gallery.close();
});
