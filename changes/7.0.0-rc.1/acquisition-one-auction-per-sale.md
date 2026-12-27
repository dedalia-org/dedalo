---
title: Lots imported one by one from the same sale link to one Auction record.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-acquisition-one-auction-per-sale
---
With sources that print no auction number, importing single lots of one sale created a new Auction record for each lot. All of them now use the code of the sale, which the review screen shows. Auctions already created are left as they are: review the ones whose code belongs to a lot. The tool also says when a listing has more pages than it reads.

For biddr.com the code was the first number in the title of the sale, so two sales of one house such as "Summer Sale 2024" and "Winter Sale 2024" shared one Auction, and the lots of the second were skipped as already imported. The code is now the identifier the site gives the sale. If you imported biddr.com sales, review the Auctions whose code is a year or a number from the title, and import the missing sales again.

Lots imported from a search on biddr.com now link to their sale by the same identifier, not by its title. Review the Auctions whose code is a sale title.
