'use strict';
(() => {
    let busy = false;
    const status = (text) => { const el = document.querySelector('#rq-status'); if (el) el.textContent = text; };
    const identity = (form) => ['site', 'kind', 'id', 'revision', 'decision'].map((key) => new FormData(form).get(key) || '').join('\n');
    async function decide(forms) {
        if (busy || !forms.length) return;
        busy = true;
        const jobs = forms.map((form) => ({ key: identity(form), body: new URLSearchParams(new FormData(form)) }));
        let done = 0;
        try {
            for (const job of jobs) {
                document.querySelectorAll('.rq button').forEach((b) => { b.disabled = true; });
                status(`Saving ${done + 1} of ${jobs.length}…`);
                const current = [...document.querySelectorAll('.rq form')].find((form) => identity(form) === job.key);
                if (!current) continue; // Another decision already removed it in the refreshed page.
                const body = new URLSearchParams(new FormData(current));
                const response = await fetch('/admin/review/action', { method: 'POST', credentials: 'same-origin', body });
                const html = new DOMParser().parseFromString(await response.text(), 'text/html');
                const main = html.querySelector('main.rq');
                if (!response.ok || !main) throw new Error('The queue could not be refreshed. Reload to check the latest state.');
                document.querySelector('main.rq').replaceWith(document.importNode(main, true));
                const error = new URL(response.url).searchParams.get('error');
                if (error) throw new Error(error);
                done += 1;
            }
            status(`${done} decision${done === 1 ? '' : 's'} saved. The queue is up to date.`);
        } catch (err) { status(`${done} saved. ${err.message}`); }
        finally { busy = false; document.querySelectorAll('.rq button').forEach((b) => { b.disabled = false; }); }
    }
    document.addEventListener('submit', (event) => {
        if (!event.target.matches('.rq form[action="/admin/review/action"]')) return;
        event.preventDefault();
        if (event.target.reportValidity()) decide([event.target]);
    });
    document.addEventListener('click', (event) => {
        const button = event.target.closest('[data-review-group]');
        if (!button) return;
        const section = button.closest('[id^="rq-"]');
        const forms = [...section.querySelectorAll('form')].filter((form) => new FormData(form).get('decision') === button.dataset.reviewGroup);
        if (forms.every((form) => form.reportValidity())) decide(forms);
    });
})();
