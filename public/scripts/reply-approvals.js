/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 * All rights reserved.
 * This source code is licensed under the license found in the
 * LICENSE file in the root directory of this source tree.
 */

document.addEventListener('DOMContentLoaded', () => {
    const ghostPost = document.querySelector('input[name="ghostPostMedia"]');
    const replyApprovals = document.getElementById('enable-reply-approvals');
    if (!ghostPost || !replyApprovals) {
        return;
    }
    const updateAvailability = () => {
        replyApprovals.disabled = ghostPost.checked;
        if (ghostPost.checked) {
            replyApprovals.checked = false;
        }
    };
    ghostPost.addEventListener('change', updateAvailability);
    updateAvailability();
});
