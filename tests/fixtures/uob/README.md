# UOB: no samples yet

TODO: no UOB transaction alert (`unialerts@uobgroup.com`) has been received yet, so there is no template
and the UOB parser is a stub (`worker/src/parsers/uob.ts`) that returns null. UOB alerts therefore go to the
Workers AI fallback and land in the review queue. When the first UOB alert arrives, add an anonymised copy
here (see ../README.md) and write the template parser against it. Don't invent the format.
