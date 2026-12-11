/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

const MAX_MEDIA_ATTACHMENTS = 20;

async function updateMediaType(attachmentsCount, attachmentListElem) {
    const attachmentsButton = document.getElementById('attachments-button');
    const atLimit = attachmentsCount >= MAX_MEDIA_ATTACHMENTS;
    attachmentsButton.setAttribute('aria-disabled', String(atLimit));
    attachmentsButton.style.opacity = atLimit ? '0.5' : '1';
    attachmentsButton.style.cursor = atLimit ? 'not-allowed' : 'pointer';
    if (attachmentListElem) {
        attachmentListElem
            .querySelectorAll('.attachment-number')
            .forEach((label, index) => {
                label.textContent = `Attachment ${index + 1}`;
                label.hidden = attachmentsCount < 2;
            });
    }
    const mediaTypeElem = document.getElementById('media-type');
    const linkAttachmentControl = document.querySelector(
        '.link-attachment-media-control'
    );
    const pollAttachmentControl = document.querySelector(
        '.poll-attachment-media-control'
    );
    const textAttachmentsEnabled =
        attachmentsCount === 0 &&
        !document.querySelector('input[name="ghostPostMedia"]').checked;
    linkAttachmentControl.style.display = textAttachmentsEnabled
        ? 'block'
        : 'none';
    pollAttachmentControl.style.display = textAttachmentsEnabled
        ? 'block'
        : 'none';
    document.getElementById('link-attachment').disabled =
        !textAttachmentsEnabled;
    pollAttachmentControl
        .querySelectorAll('input, button')
        .forEach((control) => {
            control.disabled = !textAttachmentsEnabled;
        });
    const spoilerMediaControl = document.querySelector(
        '.spoiler-media-control'
    );
    const ghostPostMediaControl = document.querySelector(
        '.ghost-post-media-control'
    );
    const autoPublishTextMediaControl = document.querySelector(
        '.auto-publish-text-media-control'
    );
    const autoPublishText = document.getElementById('autoPublishText');
    if (autoPublishText) autoPublishText.disabled = attachmentsCount > 0;

    let mediaTypeDesc;
    if (attachmentsCount === 0) {
        mediaTypeDesc = 'Text 📝';
        spoilerMediaControl.style.display = 'none';
        ghostPostMediaControl.style.display =
            document.getElementById('poll-attachment-options').style.display ===
            'none'
                ? 'block'
                : 'none';
        autoPublishTextMediaControl.style.display = 'block';
    } else if (attachmentsCount === 1) {
        const singleAttachmentType =
            attachmentListElem.querySelector('select').value;
        if (singleAttachmentType === 'Image') mediaTypeDesc = 'Image 🖼️';
        else mediaTypeDesc = 'Video 🎬';
        spoilerMediaControl.style.display = 'block';
        ghostPostMediaControl.style.display = 'none';
        autoPublishTextMediaControl.style.display = 'none';
    } else {
        mediaTypeDesc = 'Carousel 🎠';
        spoilerMediaControl.style.display = 'block';
        ghostPostMediaControl.style.display = 'none';
        autoPublishTextMediaControl.style.display = 'none';
    }

    mediaTypeElem.innerText = mediaTypeDesc;
}

document.addEventListener('DOMContentLoaded', async () => {
    await processFormAsync((id) => `/publish/${id}`);

    const attachmentsButton = document.getElementById('attachments-button');
    attachmentsButton.addEventListener('click', async (e) => {
        e.preventDefault();

        const attachmentsList = document.getElementById('attachments-list');
        if (attachmentsList.children.length >= MAX_MEDIA_ATTACHMENTS) return;
        const template = document.getElementById('attachment-template');

        const div = document.createElement('div');
        div.innerHTML = template.textContent;
        attachmentsList.appendChild(div);

        const deleteElem = div.querySelector('span.delete');
        deleteElem.addEventListener('click', async (e) => {
            const parentDiv = e.target.parentNode.parentNode;
            parentDiv.remove();

            await updateMediaType(
                attachmentsList.children.length,
                attachmentsList
            );
        });

        const mediaTypeSelectElem = div.querySelector('select');
        mediaTypeSelectElem.addEventListener('change', async () => {
            await updateMediaType(
                attachmentsList.children.length,
                attachmentsList
            );
        });

        await updateMediaType(attachmentsList.children.length, attachmentsList);
    });

    await updateMediaType(0, null);

    const attachPollButton = document.getElementById('poll-attachment-button');
    attachPollButton.addEventListener('click', async (e) => {
        e.preventDefault();

        const pollAttachmentOptions = document.getElementById(
            'poll-attachment-options'
        );
        const ghostPostMediaControl = document.querySelector(
            '.ghost-post-media-control'
        );
        if (pollAttachmentOptions.style.display === 'none') {
            pollAttachmentOptions.style.display = 'block';
            ghostPostMediaControl.style.display = 'none';
        } else {
            pollAttachmentOptions.style.display = 'none';
            pollAttachmentOptions
                .querySelectorAll('input[type="text"]')
                .forEach((input) => (input.value = ''));
            ghostPostMediaControl.style.display = 'block';
        }
        attachPollButton.textContent =
            pollAttachmentOptions.style.display === 'none'
                ? 'Attach Poll 🗳️'
                : 'Remove Poll 🗳️';
    });

    const ghostPostCheckbox = document.querySelector(
        'input[name="ghostPostMedia"]'
    );
    const topicTagMediaControl = document.querySelector(
        '.topic-tag-media-control'
    );
    const linkAttachmentMediaControl = document.querySelector(
        '.link-attachment-media-control'
    );
    const attachImageMediaControl = document.querySelector(
        '.attach-image-media-control'
    );
    const replyOptionsMediaControl = document.querySelector(
        '.reply-options-media-control'
    );

    const instagramStoryMode = document.getElementById('instagram-story-mode');
    const topicTagInput = document.getElementById('topic-tag');
    const linkAttachmentInput = document.getElementById('link-attachment');
    const locationInput = document.getElementById('location-id');
    const replyControlSelect = document.getElementById('reply-control');
    const attachmentsList = document.getElementById('attachments-list');
    const pollAttachmentOptions = document.getElementById(
        'poll-attachment-options'
    );

    const aiCheckbox = document.getElementById('is-made-with-ai');
    if (ghostPostCheckbox) {
        ghostPostCheckbox.addEventListener('change', async () => {
            if (aiCheckbox) {
                aiCheckbox.disabled = ghostPostCheckbox.checked;
                if (ghostPostCheckbox.checked) aiCheckbox.checked = false;
            }
            if (locationInput) {
                locationInput.disabled = ghostPostCheckbox.checked;
                if (ghostPostCheckbox.checked) locationInput.value = '';
            }
            // When ghost post is checked, disable fields that are not relevant to ghost posts
            if (ghostPostCheckbox.checked) {
                if (instagramStoryMode) {
                    instagramStoryMode.value = 'off';
                    instagramStoryMode.disabled = true;
                }
                topicTagMediaControl.style.display = 'none';
                linkAttachmentMediaControl.style.display = 'none';
                attachPollButton.style.display = 'none';
                attachImageMediaControl.style.display = 'none';
                replyOptionsMediaControl.style.display = 'none';

                if (topicTagInput) topicTagInput.value = '';
                if (linkAttachmentInput) linkAttachmentInput.value = '';
                if (replyControlSelect) replyControlSelect.value = '';
                if (attachmentsList) attachmentsList.innerHTML = '';
                if (pollAttachmentOptions) {
                    pollAttachmentOptions.style.display = 'none';
                    attachPollButton.textContent = 'Attach Poll 🗳️';
                    const pollInputs =
                        pollAttachmentOptions.querySelectorAll(
                            'input[type="text"]'
                        );
                    pollInputs.forEach((input) => (input.value = ''));
                }

                await updateMediaType(0, null);
            } else {
                if (instagramStoryMode) instagramStoryMode.disabled = false;
                // When the checkbox is unchecked, enable all fields
                topicTagMediaControl.style.display = 'block';
                linkAttachmentMediaControl.style.display = 'block';
                attachPollButton.style.display = 'block';
                attachImageMediaControl.style.display = 'block';
                replyOptionsMediaControl.style.display = 'block';
                await updateMediaType(
                    attachmentsList.children.length,
                    attachmentsList
                );
            }
        });
    }
});
