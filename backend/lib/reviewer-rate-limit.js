'use strict';
function createReviewerRateLimit({maxAttempts=20,windowMs=10*60*1000,now=Date.now}={}){
  let failures=0;
  let resetAt=0;
  function refresh(){if(now()>=resetAt){failures=0;resetAt=now()+windowMs;}}
  return {
    check(){refresh();return failures<maxAttempts;},
    fail(){refresh();failures=Math.min(maxAttempts,failures+1);},
    reset(){failures=0;resetAt=now()+windowMs;},
  };
}
module.exports={createReviewerRateLimit};
