/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

/* exported processFormAsync */

let loadingOverlay;

document.addEventListener('DOMContentLoaded', () => {
    loadingOverlay = document.getElementById('loadingOverlay');
});

function onAsyncRequestStarting() {
    if (loadingOverlay) {
        loadingOverlay.style.display = 'block';
    }
}

function onAsyncRequestEnded() {
    if (loadingOverlay) {
        loadingOverlay.style.display = 'none';
    }
}

function isPollInputValid(data) {
    const pollOptionA = data.get('pollOptionA');
    const pollOptionB = data.get('pollOptionB');
    const pollOptionC = data.get('pollOptionC');
    const pollOptionD = data.get('pollOptionD');
    const pollAttached =
        pollOptionA || pollOptionB || pollOptionC || pollOptionD;

    if (!pollAttached) return true;

    const [optionA, optionB, optionC, optionD] = [
        pollOptionA,
        pollOptionB,
        pollOptionC,
        pollOptionD,
    ].map((option) => (typeof option === 'string' ? option.trim() : ''));
    if (!optionA || !optionB) {
        alert('Options A and B are required for polls.');
        return false;
    }

    if (optionD && !optionC) {
        alert('Option D cannot be used without option C.');
        return false;
    }

    const encoder = new TextEncoder();
    if (
        [optionA, optionB, optionC, optionD].some(
            (option) => encoder.encode(option).length > 25
        )
    ) {
        alert('Each poll option must fit within 25 UTF-8 bytes.');
        return false;
    }

    return true;
}

function isAttachmentsInputValid(data) {
    const pollAttached =
        data.get('pollOptionA') ||
        data.get('pollOptionB') ||
        data.get('pollOptionC') ||
        data.get('pollOptionD');
    const linkAttached = data.get('linkAttachment');
    const hasMediaAttachment = data.has('attachmentType[]');
    const autoPublishText = data.get('autoPublishText');

    if (pollAttached && linkAttached) {
        alert('Link attachments and poll attachments cannot be used together.');
        return false;
    }

    if (hasMediaAttachment && autoPublishText) {
        alert('Media attachments cannot be automatically published.');
        return false;
    }

    if (hasMediaAttachment && linkAttached) {
        alert('Link attachments can only be used with text posts.');
        return false;
    }

    if (hasMediaAttachment && pollAttached) {
        alert('Poll attachments can only be used with text posts.');
        return false;
    }

    return true;
}

function isFormDataValid(data) {
    if (!isPollInputValid(data) || !isAttachmentsInputValid(data)) {
        return false;
    }

    return true;
}

async function processFormAsync(urlGenerator) {
    const form = document.getElementById('form');
    const uncertaintyMessage = document.getElementById('publish-uncertainty');
    const formError = document.getElementById('form-error');
    function showError(message) {
        if (formError) {
            formError.textContent = message;
            formError.hidden = false;
        } else {
            alert(message);
        }
    }
    let submitting = false;
    function showUnconfirmedPublish() {
        uncertaintyMessage.textContent =
            'Publishing was not confirmed. Check Threads before trying again.';
    }

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (submitting) return;
        if (formError) {
            formError.textContent = '';
            formError.hidden = true;
        }

        const button = document.getElementById('submit');
        const formData = new FormData(e.target, button);
        if (!isFormDataValid(formData)) return;

        const action = form.getAttribute('action');
        const manualPublish = action === '/publish';
        const autoPublish =
            action === '/upload' &&
            !formData.has('attachmentType[]') &&
            formData.get('autoPublishText') === 'on';
        const publishesPost = manualPublish || autoPublish;
        const wantsStory = manualPublish
            ? formData.get('story') === '1'
            : ['light', 'dark'].includes(formData.get('instagramStoryMode'));
        submitting = true;
        button.disabled = true;
        onAsyncRequestStarting();

        let destination;
        let unconfirmed = false;
        let resultShown = false;
        try {
            const response = await fetch(action, {
                method: 'POST',
                mode: 'same-origin',
                headers: {
                    'X-CSRF-Token':
                        document.querySelector('meta[name="csrf-token"]')
                            ?.content ?? '',
                },
                body: formData,
            });
            const data = await response.json().catch(() => null);
            const keys = data && Object.keys(data);
            const validID =
                typeof data?.id === 'string' && /^[1-9]\d*$/.test(data.id);
            const storyMessages = {
                SUCCESS: 'The post was shared to Instagram Stories.',
                FAILED: 'Sharing to Instagram Stories failed.',
                UNKNOWN: 'Sharing to Instagram Stories could not be confirmed.',
            };
            if (
                response.ok &&
                publishesPost &&
                (wantsStory || manualPublish) &&
                keys?.length === 2 &&
                validID &&
                typeof data.storyStatus === 'string' &&
                Object.hasOwn(storyMessages, data.storyStatus)
            ) {
                const result = document.getElementById('story-result');
                document.getElementById('story-result-status').textContent =
                    storyMessages[data.storyStatus];
                document.getElementById(
                    'story-result-link'
                ).href = `/threads/${data.id}`;
                (
                    document.getElementById('publish-controls') ?? form
                ).style.display = 'none';
                result.hidden = false;
                resultShown = true;
                result.focus();
                return;
            } else if (
                response.ok &&
                !autoPublish &&
                (!manualPublish || !wantsStory) &&
                keys?.length === 1 &&
                validID
            ) {
                destination = urlGenerator(data.id);
                if (!manualPublish && wantsStory) destination += '?story=1';
            } else if (
                response.ok &&
                autoPublish &&
                !wantsStory &&
                keys?.length === 1 &&
                typeof data.redirectUrl === 'string' &&
                /^\/threads\/[1-9]\d*$/.test(data.redirectUrl)
            ) {
                destination = data.redirectUrl;
            } else if (
                publishesPost &&
                !(
                    !response.ok &&
                    [400, 401, 403, 429].includes(response.status) &&
                    data?.error === true
                )
            ) {
                unconfirmed = true;
                showUnconfirmedPublish();
            } else if (response.ok) {
                showError('The server returned an unexpected response.');
            } else {
                showError(
                    typeof data?.message === 'string' && data.message.trim()
                        ? data.message
                        : 'Unable to submit the form. Reload the page and try again.'
                );
            }
        } catch {
            if (publishesPost) {
                unconfirmed = true;
                showUnconfirmedPublish();
            } else {
                showError('Unable to submit the form.');
            }
        } finally {
            onAsyncRequestEnded();
            if (!destination && !unconfirmed && !resultShown) {
                submitting = false;
                button.disabled = false;
            }
        }

        if (destination) window.location.href = destination;
    });
}
