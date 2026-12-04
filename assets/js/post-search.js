(() => {
  const form = document.querySelector('[data-post-search]');
  if (!form) return;

  const input = form.querySelector('input[type="search"]');
  const posts = [...document.querySelectorAll('[data-post-list] > li')];
  const count = document.querySelector('[data-post-count]');
  const empty = document.querySelector('[data-post-empty]');
  const topics = [...document.querySelectorAll('[data-topic]')];

  const termsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

  const matches = (post, terms) => terms.every((term) => post.dataset.search.includes(term));

  const render = () => {
    const query = input.value.trim();
    const terms = termsOf(query);
    const visible = posts.filter((post) => {
      post.hidden = !matches(post, terms);
      return !post.hidden;
    });

    empty.hidden = visible.length > 0;
    count.textContent = terms.length ? `${visible.length} of ${posts.length}` : '';
    topics.forEach((topic) => {
      topic.setAttribute('aria-pressed', String(topic.dataset.topic.toLowerCase() === query.toLowerCase()));
    });
  };

  const search = (query) => {
    input.value = query;
    render();
  };

  input.addEventListener('input', render);
  form.addEventListener('submit', (event) => event.preventDefault());
  document.querySelector('[data-post-reset]').addEventListener('click', () => {
    search('');
    input.focus();
  });
  topics.forEach((topic) => {
    topic.addEventListener('click', () => {
      const isActive = topic.getAttribute('aria-pressed') === 'true';
      search(isActive ? '' : topic.dataset.topic);
    });
  });

  search(new URLSearchParams(location.search).get('q') ?? '');
})();
