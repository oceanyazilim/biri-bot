/** Default text content for Ocean's panels. Administrators can change all of it without touching code. */

export const DEFAULT_RULES_TITLE = 'Rules';
export const DEFAULT_RULES_FOOTER = 'Ocean — Independent Music. Global Community.';

export const DEFAULT_RULES = `Ocean is a community for artists, producers, creators, and music enthusiasts. Our goal is to maintain a professional, welcoming, and creative environment where everyone can connect, collaborate, and grow.

**Community Conduct**

**1.** Treat everyone with respect, regardless of their background, identity, experience, or position within the music industry.

**2.** Harassment, bullying, discrimination, hate speech, threats, and targeted abuse are not permitted.

**3.** Keep conversations appropriate and constructive. Avoid unnecessary drama, personal disputes, and deliberately disruptive behavior.

**4.** Explicit, sexually inappropriate, excessively violent, or otherwise harmful content is not permitted.

**Music & Intellectual Property**

**5.** Only submit or share music, artwork, samples, and other creative material that you own or are authorized to use.

**6.** Copyright infringement, unauthorized sampling, stolen content, and falsely claiming ownership of another creator's work are not permitted.

**7.** Artificial streaming, purchased engagement, fraudulent promotion, and manipulation of music platform statistics are prohibited.

**8.** Do not impersonate artists, producers, record labels, distributors, or other industry professionals.

**Demo Submissions**

**9.** All demo submissions must be made through the official ticket system.

**10.** Include your artist name, track name, and a valid demo link or audio file. Clearly disclose collaborators and relevant third-party material.

**11.** Do not repeatedly submit the same track, create unnecessary tickets, or pressure our A&R team for a response.

**12.** Submitting a demo does not guarantee acceptance, a recording agreement, distribution, or release through Ocean.

**Promotion & Communication**

**13.** Share your music, artwork, and creative projects only in the appropriate designated channels.

**14.** Spam, unsolicited advertising, mass mentions, and unwanted promotional direct messages are not permitted.

**15.** Keep conversations relevant to their respective channels and avoid intentionally disrupting ongoing discussions.

**Privacy & Security**

**16.** Do not share another person's private information, conversations, unreleased music, or confidential documents without permission.

**17.** Scams, phishing links, malicious files, fraudulent offers, and attempts to obtain another member's credentials are strictly prohibited.

**18.** Ocean staff will never ask for your Discord password, authentication codes, or account recovery credentials.

**Moderation & Platform Policies**

**19.** Respect moderation decisions. If you believe an action was incorrect, contact the appropriate staff members privately.

**20.** Attempting to evade moderation actions through alternative accounts or other methods is prohibited.

**21.** Discord's Terms of Service and Community Guidelines apply to everyone in this server.

Violations may result in warnings, restrictions, temporary suspensions, or permanent removal, depending on their severity.`;

export const DEFAULT_TICKET_PANEL = {
  title: 'Send New Demo',
  description:
    'To submit your demo, click the Create Ticket button below.\n\n' +
    'Please make sure your demo is complete and ready for review.\n\n' +
    'Include the following in your ticket:\n' +
    '• Demo link (SoundCloud, Google Drive, etc.) or audio file\n' +
    '• Artist name\n' +
    '• Track name',
  footer: 'Ocean — Demo Submissions',
  buttonLabel: 'Create Ticket',
  buttonEmoji: '📩',
  color: '#FFFFFF',
};

export const DEFAULT_TICKET_WELCOME = {
  title: 'Demo Submission',
  description:
    'If this demo is a collaboration, please mention your collaborators in this ticket.\n\n' +
    'Please provide your artist name, track name, and demo link or audio file.',
  footer: 'Ocean — Demo Submissions',
};

export const DEFAULT_WELCOME = {
  title: 'Welcome to {server.name}',
  description:
    'Hey {member.mention}, welcome to our community.\n\n' +
    'Please make sure to read our rules before getting started: {rules.channel}\n\n' +
    'If you would like to submit your music, head over to our demo submission channel: {tickets.channel}\n\n' +
    'You are member #{member.count}.',
  leaveMessage: '**{member.name}** has left the server.',
};

export const DEFAULT_BOOST = {
  title: 'Thank you for boosting!',
  description: 'Thank you {member.mention} for supporting {server.name}.\n\nYour support helps our community grow.',
};
