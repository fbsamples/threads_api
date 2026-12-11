/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

const QUERYING_STATUS_TEXT = '...';
const QUERY_CONTAINER_STATUS_TIMEOUT_IN_SECONDS = 5;

document.addEventListener('DOMContentLoaded', async () => {
    await processFormAsync((id) => `/threads/${id}`);

    queryContainerStatus();
});

async function queryContainerStatus() {
    const containerId = document
        .getElementById('container-id')
        .getAttribute('value');

    const statusDOMElement = document.getElementById('container-status');
    document.getElementById('submit').disabled = true;
    statusDOMElement.innerText = QUERYING_STATUS_TEXT;

    onAsyncRequestStarting();

    let status;
    try {
        const response = await fetch(
            `/container/status/${encodeURIComponent(containerId)}`
        );
        if (response.ok) ({ status } = await response.json());
    } catch {
        // Show the fixed status message below.
    } finally {
        onAsyncRequestEnded();
    }

    const errorMessage = document.getElementById('error-message');
    errorMessage.textContent = '';
    switch (status) {
        case 'FINISHED':
            document.getElementById('submit').removeAttribute('disabled');
            break;
        case 'IN_PROGRESS':
            setTimeout(
                queryContainerStatus,
                QUERY_CONTAINER_STATUS_TIMEOUT_IN_SECONDS * 1000
            );
            break;
        case 'ERROR':
            errorMessage.textContent = 'The post could not be processed.';
            break;
        case 'EXPIRED':
            document.getElementById('error-message').textContent =
                'The media container expired without publishing.';
            break;
        case 'PUBLISHED':
            document.getElementById('error-message').textContent =
                'This media has already been published. Check Threads for your post.';
            break;
        default:
            status = 'Unknown';
            errorMessage.textContent =
                'Unable to check the post status. Refresh this page to try again.';
            break;
    }

    updateView(statusDOMElement, status);
}

function updateView(statusDOMElement, status) {
    statusDOMElement.innerText = status;

    const explanationTemplate = document.getElementById(
        `template-status-${status}`
    );
    const explanationParentDOMElement =
        document.getElementById('status-explanation');
    if (explanationParentDOMElement) {
        explanationParentDOMElement.replaceChildren(
            ...(explanationTemplate
                ? [explanationTemplate.content.cloneNode(true)]
                : [])
        );
    }
}
