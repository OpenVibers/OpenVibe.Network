'use strict';
// Never encode a private profile's cross-service subject in an image URL, card link or action.
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SITE = 'https://openvibe.network';
function publicSubject(user) {
    return Number(user.profile_public) && SUBJECT_RE.test(user.subject_id || '') ? user.subject_id : null;
}
function profileUrl(username) {
    return `${SITE}/@${encodeURIComponent(username.toLowerCase())}`;
}
/** `faces`: the setting in force (server/profile/faces.js). With 'names' the address carries f=n, a new address when the
 *  switch turns, so a link preview or a mail program that keeps pictures by address never shows the old one. */
function avatarUrl(user, size = 160, faces = 'letters') {
    const subject = publicSubject(user);
    const path = subject ? 'u/' + subject : encodeURIComponent(user.username.toLowerCase());
    return `${SITE}/avatar/${path}?s=${size}${faces === 'names' ? '&f=n' : ''}`;
}
module.exports = { SUBJECT_RE, SITE, publicSubject, profileUrl, avatarUrl };
