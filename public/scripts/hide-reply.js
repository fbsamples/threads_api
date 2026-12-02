/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

document.addEventListener('DOMContentLoaded', () => {
    const hideForms = document.getElementsByClassName('hide-reply');
    for (const form of hideForms) {
        const submitButton = form.querySelector('input[type="submit"]');
        let busy = false;
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (busy) return;

            busy = true;
            submitButton.disabled = true;
            onAsyncRequestStarting();
            try {
                const action = new URL(
                    form.getAttribute('action'),
                    window.location.href
                );
                if (action.origin !== window.location.origin) return;
                const response = await fetch(action.href, {
                    method: 'POST',
                    mode: 'same-origin',
                    headers: {
                        'X-CSRF-Token':
                            document.querySelector('meta[name="csrf-token"]')
                                ?.content ?? '',
                    },
                    body: new FormData(form),
                });
                const result = response.ok ? await response.json() : null;
                if (result?.success !== true || result.error) {
                    alert('Unable to update the reply. Try again.');
                    return;
                }
                const hidden = action.searchParams.get('hide') === 'true';
                action.searchParams.set('hide', String(!hidden));
                form.setAttribute('action', action.pathname + action.search);
                submitButton.value = hidden ? 'Unhide' : 'Hide';
            } catch {
                alert('Unable to update the reply. Try again.');
            } finally {
                busy = false;
                submitButton.disabled = false;
                onAsyncRequestEnded();
            }
        });
    }
});
