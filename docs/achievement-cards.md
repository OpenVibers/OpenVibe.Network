# Achievement cards

Persist Quest achievement groups, project Games levels and unlocks and Inventory items as rich cards, and notify the achievement owner about replies through the existing notification service. See OpenVibe.Contracts docs/achievement-cards.md for the coordinated library release and deployment order. Apply migrations/0165_feed_achievements.sql before starting the new service. No OAuth grants are added.

Until the pinned openvibe-contracts defines feed.achievement@1, the feed.item@1 achievements field and quest.completed@1 (OpenVibe.Contracts #637), all of it stays off by itself (server/feed/achievement-contract.js): cards keep the old wire shape, Quest badges stay the two newest sentences, and Network does not subscribe to quest.completed or community.comment.created until the pinned network manifest declares it consumes them. The pin round that brings that release turns it on.
