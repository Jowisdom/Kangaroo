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
    preview.src = button.dataset.img + '.png';
  });
}
for (const button of document.querySelectorAll('[data-detail]')) {
  button.addEventListener('click', () => {
    activate(button);
    document.querySelector('#detail').textContent = button.dataset.detail;
  });
}
document.querySelector('#zoomBtn').addEventListener('click', () => {
  gallery.querySelector('img').src = preview.src;
  gallery.showModal();
});
gallery.addEventListener('click', () => gallery.close());
